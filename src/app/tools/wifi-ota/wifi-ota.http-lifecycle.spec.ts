import 'zone.js';
import { provideZoneChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MdnsService, MdnsWatchEvent } from 'capacitor-mdns';
import { WifiOtaPage } from './wifi-ota.page';
const request = vi.hoisted(() => vi.fn());
const mdns = vi.hoisted(() => ({
  addListener: vi.fn(),
  watch: vi.fn(async (): Promise<void> => undefined),
  unwatch: vi.fn(async (): Promise<void> => undefined),
}));
vi.mock('capacitor-mdns', () => ({ Mdns: mdns }));
vi.mock('@capacitor/core', async importOriginal =>
  Object.assign({}, await importOriginal<typeof import('@capacitor/core')>(), { CapacitorHttp: { request } }));

// Network boundary only: callbacks can arrive after abort or be queued just
// before it. The real page upload/cancel/destroy/state methods run unchanged.
class ControlledRequest {
  static last: ControlledRequest;
  status = 0;
  responseText = '';
  timeout = 0;
  responseType = '';
  upload: { onprogress?: (event: ProgressEvent) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  ontimeout?: () => void;
  onabort?: () => void;
  sent = false;
  abort = vi.fn(); // Deliberately no synchronous settlement; network result is unknown.
  constructor() { ControlledRequest.last = this; }
  open = vi.fn();
  setRequestHeader = vi.fn();
  send() { this.sent = true; }
  complete() { this.status = 200; this.responseText = 'OK'; this.onload?.(); }
  fail() { this.onerror?.(); }
  progress() {
    this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 } as ProgressEvent);
  }
}

function fixture() {
  const changes = vi.fn();
  type Args = ConstructorParameters<typeof WifiOtaPage>;
  const page = new WifiOtaPage(
    { run: (fn: () => unknown) => fn() } as unknown as Args[0],
    { detectChanges: changes, markForCheck: vi.fn() } as unknown as Args[1],
    { create: vi.fn(async () => ({ present: vi.fn() })) } as unknown as Args[2],
  );
  Object.defineProperty(page, 'isNative', { value: false, configurable: true });
  page.signedMode = false;
  page.host = '192.168.1.31';
  page.firmwareFile = new File(['synthetic'], 'fixture.bin');
  return { page, changes };
}

describe('HTTP OTA upload lifecycle', () => {
  beforeEach(() => {
    vi.stubGlobal('XMLHttpRequest', ControlledRequest);
    vi.stubGlobal('localStorage', { setItem: vi.fn(), getItem: vi.fn(() => null) });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  describe('mDNS selection', () => {
    let page: WifiOtaPage;
    let emit: (event: MdnsWatchEvent) => void;
    const subscriptions = new Set<{ discover?: typeof emit }>();
    const publish = (event: MdnsWatchEvent) => {
      for (const subscription of subscriptions) subscription.discover?.(event);
    };
    function gate() {
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      return { pending, release };
    }
    const nextTurn = () => new Promise<void>(resolve => setTimeout(resolve, 0));
    const a: MdnsService = {
      name: 'A', type: '_arduino._tcp.', domain: 'local.', port: 65280, hostname: 'a.local.',
      ipv4Addresses: ['192.168.1.31'], ipv6Addresses: [], txtRecord: { user: 'user-a', pass: 'pass-a' },
    };
    const b = { ...a, name: 'B', hostname: 'b.local.', txtRecord: { user: 'user-b', pass: 'pass-b' } };

    beforeEach(async () => {
      page = fixture().page;
      Object.defineProperty(page, 'isNative', { value: true });
      request.mockReset().mockRejectedValue(new Error('unexpected HTTP'));
      subscriptions.clear();
      mdns.watch.mockClear();
      mdns.unwatch.mockClear();
      mdns.addListener.mockClear().mockImplementation(async (event, listener) => {
        if (event === 'discover') emit = listener;
        const subscription = { discover: event === 'discover' ? listener : undefined };
        subscriptions.add(subscription);
        return { remove: async () => { subscriptions.delete(subscription); } };
      });
      await page.startDiscovery();
      emit({ action: 'resolved', service: a });
      page.selectTarget(page.targets[0]);
      expect(page.canUpload).toBe(true);
      expect(page.username).toBe('user-a');
    });
    afterEach(async () => { await page.stopDiscovery(false); });

    async function expectReselection() {
      expect(page.selectedTargetId).toBe('');
      expect(page.host).toBe('');
      expect(page.username).not.toBe('user-a');
      expect(page.password).not.toBe('pass-a');
      expect(page.firmwareFile?.name).toBe('fixture.bin');
      expect(page.canUpload).toBe(false);
      await page.upload();
      expect(request).not.toHaveBeenCalled();
      expect(localStorage.setItem).not.toHaveBeenCalled();
    }

    it('requires a new selection after removal and reuse of the same address by another service', async () => {
      const stale = page.targets[0];
      emit({ action: 'removed', service: a });
      expect(page.targets).toHaveLength(0);
      emit({ action: 'resolved', service: b });
      expect(page.targets.map(row => row.name)).toEqual(['B']);
      await expectReselection();
      page.selectTarget(stale);
      expect(page.canUpload).toBe(false);
      page.selectTarget(page.targets[0]);
      expect(page.canUpload).toBe(true);
      expect(page.username).toBe('user-b');
      expect(page.password).toBe('pass-b');
    });

    it('retires a named service even if its removal lacks host, port and TXT', async () => {
      emit({ action: 'removed', service: {
        ...a, name: 'a', port: 0, hostname: '', ipv4Addresses: [], txtRecord: {},
      } });
      expect(page.targets).toHaveLength(0);
      await expectReselection();
    });

    it('does not transfer a selection on replacement without a removal event', async () => {
      emit({ action: 'resolved', service: b });
      expect(page.targets.map(row => row.name)).toEqual(['B']);
      await expectReselection();
      page.selectTarget(page.targets[0]);
      emit({ action: 'removed', service: a }); // late removal at the reused endpoint
      expect(page.targets.map(row => row.name)).toEqual(['B']);
      expect(page.canUpload).toBe(true);
    });

    it('retires the previous resolution when the same instance moves', async () => {
      emit({ action: 'resolved', service: { ...a, ipv4Addresses: ['192.168.1.32'] } });
      expect(page.targets.map(row => row.host)).toEqual(['192.168.1.32']);
      await expectReselection();
    });

    it('requires a new selection on re-resolution even if the instance and endpoint match', async () => {
      emit({ action: 'resolved', service: { ...a, txtRecord: b.txtRecord } });
      await expectReselection();
      page.selectTarget(page.targets[0]);
      expect(page.username).toBe('user-b');
      expect(page.password).toBe('pass-b');
    });

    it('keeps selection and edited credentials on an unchanged resolution or a new fallback address', async () => {
      const selected = page.targets[0];
      page.username = 'edited-user';
      page.password = 'edited-pass';
      page.connectionEdited();
      // Android re-emits when a later answer adds IPv6, even if IPv4 is still preferred.
      const dual = { ...a, ipv6Addresses: ['2001:db8::31'] };
      for (const service of [dual, { ...dual, txtRecord: { pass: 'pass-a', user: 'user-a' } }]) {
        emit({ action: 'resolved', service });
        expect(page.selectedTargetId).toBe(selected.id);
        expect(page.targets[0]).toBe(selected);
        expect(page.username).toBe('edited-user');
        expect(page.password).toBe('edited-pass');
        expect(page.canUpload).toBe(true);
      }
      emit({ action: 'resolved', service: { ...dual, hostname: 'other.local.' } });
      await expectReselection();
    });

    it('invalidates a discovered draft immediately on refresh and ignores the old watch', async () => {
      const oldEmit = emit;
      const refresh = page.startDiscovery();
      expect(page.canUpload).toBe(false);
      await refresh;
      emit({ action: 'resolved', service: a });
      await expectReselection();
      page.selectTarget(page.targets[0]);
      oldEmit({ action: 'removed', service: a });
      expect(page.canUpload).toBe(true);
      expect(page.targets).toHaveLength(1);
    });

    it('keeps the new port live when a stop and rescan overlap a delayed unwatch', async () => {
      const oldClose = gate();
      const newOpen = gate();
      mdns.unwatch.mockImplementationOnce(() => oldClose.pending);
      mdns.watch.mockImplementationOnce(() => newOpen.pending);
      const stopping = page.toggleDiscovery();
      const restarting = page.toggleDiscovery();
      await nextTurn(); // Drain the JS registration steps while native unwatch is held.
      const registrationsBeforeClose = mdns.addListener.mock.calls.length;
      const old = { ...a, port: 8080 };
      publish({ action: 'resolved', service: old });
      oldClose.release();
      await stopping;
      newOpen.release();
      await restarting;

      publish({ action: 'removed', service: old });
      publish({ action: 'resolved', service: { ...a, port: 8090 } });
      expect(page.targets.map(target => target.port)).toEqual([8090]);
      expect(registrationsBeforeClose).toBe(2);
      expect(subscriptions.size).toBe(2);
      expect(page.isScanning).toBe(true);
      await expectReselection();
      page.selectTarget(page.targets[0]);
      expect(page.port).toBe(8090);
      expect(page.canUpload).toBe(true);
      await page.stopDiscovery();
      expect(subscriptions.size).toBe(0);
      expect(mdns.unwatch).toHaveBeenCalledTimes(2);
    });

    it('retires a late watch before its successor registers and preserves the hand-entered draft', async () => {
      const entered = gate();
      const oldOpen = gate();
      mdns.watch.mockImplementationOnce(() => { entered.release(); return oldOpen.pending; });
      const opening = page.startDiscovery();
      await entered.pending;
      const stopping = page.toggleDiscovery();
      page.host = 'manual.invalid';
      page.connectionEdited(true);
      page.username = 'manual-user';
      page.password = 'manual-pass';
      const restarting = page.toggleDiscovery();
      await nextTurn();
      const watchesBeforeRelease = mdns.watch.mock.calls.length;
      oldOpen.release();
      await Promise.all([opening, stopping, restarting]);
      publish({ action: 'resolved', service: { ...a, port: 8090 } });
      expect(page.targets.map(target => target.port)).toEqual([8090]);
      expect(watchesBeforeRelease).toBe(2);
      expect(mdns.watch).toHaveBeenCalledTimes(3);
      expect(mdns.unwatch).toHaveBeenCalledTimes(2);
      expect(subscriptions.size).toBe(2);
      expect(page.host).toBe('manual.invalid');
      expect(page.username).toBe('manual-user');
      expect(page.password).toBe('manual-pass');
      expect(page.selectedTargetId).toBe('');
      expect(request).not.toHaveBeenCalled();
    });

    for (const destroyFirst of [true, false]) {
      const order = destroyFirst ? 'after destroying a page with a pending watch' : 'before the previous page is destroyed';
      it(`keeps the shared native watch alive when opening another page ${order}`, async () => {
        await page.stopDiscovery(false);
        const successor = fixture().page;
        Object.defineProperty(successor, 'isNative', { value: true });
        const entered = gate();
        const firstReply = gate();
        // The plugin replaces a single type/domain watch. Unwatch removes
        // whichever one is live, regardless of the calling page.
        let live = false;
        mdns.watch.mockImplementationOnce(async () => {
          live = true;
          entered.release();
          await firstReply.pending;
        }).mockImplementationOnce(async () => { live = true; });
        mdns.unwatch.mockImplementationOnce(async () => { live = false; });

        try {
          const first = page.startDiscovery();
          await entered.pending;
          const stale = emit;
          if (destroyFirst) {
            page.ngOnDestroy();
          } else {
            firstReply.release();
            await first;
            publish({ action: 'resolved', service: { ...a, port: 8080 } });
            page.selectTarget(page.targets[0]);
            expect(page.canUpload).toBe(true);
          }

          const second = successor.startDiscovery();
          if (destroyFirst) {
            await nextTurn();
            firstReply.release();
          } else {
            await second;
            expect(page.isScanning).toBe(false);
            expect(page.selectedTargetId).toBe('');
            expect(page.canUpload).toBe(false);
            page.ngOnDestroy();
          }
          await Promise.all([first, second, page.stopDiscovery(false)]);
          if (live) publish({ action: 'resolved', service: { ...a, port: 8090 } });
          expect(successor.targets.map(target => target.port)).toEqual([8090]);
          successor.selectTarget(successor.targets[0]);
          stale({ action: 'removed', service: a });
          expect(page.isScanning).toBe(false);
          expect(successor.isScanning).toBe(true);
          expect(subscriptions.size).toBe(2);
          expect(successor.port).toBe(8090);
          expect(successor.canUpload).toBe(true);
          expect(request).not.toHaveBeenCalled();
        } finally {
          firstReply.release();
          await successor.stopDiscovery(false);
        }
        expect(subscriptions.size).toBe(0);
        expect(mdns.unwatch).toHaveBeenCalledTimes(3);
      });
    }

    it('keeps unrelated discoveries and an explicitly entered host independent', async () => {
      const other = { ...b, ipv4Addresses: ['192.168.1.32'] };
      emit({ action: 'resolved', service: other });
      emit({ action: 'removed', service: other });
      expect(page.canUpload).toBe(true);
      expect(page.username).toBe('user-a');
      page.host = 'manual.invalid';
      page.connectionEdited(true);
      expect(page.username).toBe('');
      expect(page.password).toBe('');
      emit({ action: 'removed', service: a });
      await page.startDiscovery();
      expect(page.host).toBe('manual.invalid');
      expect(page.canUpload).toBe(true);
    });

    it('keeps same-target credential edits but never carries them to a manually changed host', () => {
      page.username = 'custom-for-a';
      page.password = 'custom-pass-a';
      page.connectionEdited();
      expect(page.selectedTargetId).toBe(page.targets[0].id);
      expect(page.username).toBe('custom-for-a');
      expect(page.password).toBe('custom-pass-a');
      page.host = 'other.invalid';
      page.connectionEdited(true);
      expect(page.username).toBe('');
      expect(page.password).toBe('');
      expect(page.selectedTargetId).toBe('');
    });

    it('drops auth on a port change and still retires the discovered host on removal', async () => {
      page.port = 8080;
      page.connectionEdited(true);
      expect(page.host).toBe(a.ipv4Addresses[0]);
      expect(page.username).toBe('');
      expect(page.password).toBe('');
      emit({ action: 'removed', service: a });
      await expectReselection();
    });

    it('preserves an entirely manual connection draft when changing its address', () => {
      const manual = fixture().page;
      manual.username = 'manual-user';
      manual.password = 'manual-pass';
      manual.host = 'manual.invalid';
      manual.connectionEdited(true);
      expect(manual.username).toBe('manual-user');
      expect(manual.password).toBe('manual-pass');
      expect(manual.canUpload).toBe(true);
    });
  });

  it.each(['QuotaExceededError', 'SecurityError'])('reports %s before sending and allows an explicit retry', async name => {
    const { page } = fixture();
    const previous = ControlledRequest.last;
    const file = page.firmwareFile;
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new DOMException('', name); });
    await page.upload();
    expect(page.state).toBe('error');
    expect(page.statusMessage).toContain('未发送');
    expect(page.statusDetail).toContain('存储');
    expect(page.isBusy).toBe(false);
    expect(page.firmwareFile).toBe(file);
    expect(ControlledRequest.last).toBe(previous);
    const retry = page.upload();
    expect(ControlledRequest.last).not.toBe(previous);
    ControlledRequest.last.complete();
    await retry;
    expect(page.state).toBe('success');
  });

  it('keeps a previous unconfirmed upload visible when saving the next target fails', async () => {
    const { page } = fixture();
    const first = page.upload();
    const prior = ControlledRequest.last;
    prior.ontimeout!();
    await first;
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error('storage'); });
    await page.upload();
    expect(page.statusMessage).toContain('未发送');
    expect(page.statusDetail).toMatch(/核对.*上次目标设备.*版本/);
    expect(ControlledRequest.last).toBe(prior);
  });

  it('normal HTTP 200 completes once and shows full progress', async () => {
    const { page } = fixture();
    const done = page.upload();
    const request = ControlledRequest.last;
    expect(request.sent).toBe(true);
    request.progress();
    expect(page.progress).toBeGreaterThan(10);
    request.complete();
    await done;
    expect(page.state).toBe('success');
    expect(page.progress).toBe(100);
    expect(page.isBusy).toBe(false);
  });

  it('retires the previous HTTP result on manual edits without attributing it to another target', async () => {
    TestBed.configureTestingModule({ imports: [WifiOtaPage], providers: [
      provideZoneChangeDetection(), provideRouter([]), provideIonicAngular({ animated: false }),
    ] });
    const view = TestBed.createComponent(WifiOtaPage);
    const page = view.componentInstance;
    const el = view.nativeElement as HTMLElement;
    Object.defineProperty(page, 'isNative', { value: false });
    view.autoDetectChanges();
    await view.whenStable();
    const target = { id: 'one', name: '设备一', host: 'one.invalid', port: 8080,
      uploadPath: '/sketch', username: 'demo', password: 'demo', txt: {} };
    page.targets = [target];
    page.firmwareFile = new File(['synthetic'], 'fixture.bin');
    for (const [selector, value, changedTarget] of [
      ['.host-field input', 'two.invalid', true],
      ['.port-field input', '8888', true],
      ['input[placeholder="/sketch"]', '/other', true],
      ['input[autocomplete="username"]', 'other', false],
      ['input[autocomplete="current-password"]', 'updated', false],
      ['.timeout-field input', '90', false],
      ['.toggle-chip', '', true],
    ] as const) {
      page.selectTarget(target);
      view.detectChanges();
      await view.whenStable();
      const done = page.upload();
      const current = ControlledRequest.last;
      current.complete();
      await done;
      view.detectChanges();
      expect(el.querySelector('.ota-status.success')).not.toBeNull();
      if (selector === '.toggle-chip') {
        el.querySelector<HTMLButtonElement>(selector)!.click();
      } else {
        const field = el.querySelector<HTMLInputElement>(selector)!;
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      view.detectChanges();
      await view.whenStable();
      if (selector === '.host-field input') expect(page.targetPreview).toContain('two.invalid');
      expect(el.querySelector('.ota-status.success'), selector).toBeNull();
      expect(page.statusMessage, selector).not.toContain('已上传');
      expect(page.progress, selector).toBe(0);
      if (changedTarget) expect(page.selectedTargetId, selector).toBe('');
      expect(ControlledRequest.last).toBe(current);
    }
  });

  it('keeps the transfer intact while busy and resets progress on file replacement', async () => {
    const { page } = fixture();
    const file = new File(['updated'], 'other.bin');
    const choose = () => page.chooseFirmware({ target: { files: [file], value: '' } } as unknown as Event);
    const done = page.upload();
    const current = ControlledRequest.last;
    current.progress();
    const progress = page.progress;
    page.toggleHttps();
    page.clearFirmware();
    await choose();
    expect(page.state).toBe('uploading');
    expect(page.progress).toBe(progress);
    expect(page.useHttps).toBe(false);
    expect(page.firmwareFile?.name).toBe('fixture.bin');
    expect(current.abort).not.toHaveBeenCalled();
    current.complete();
    await done;
    page.clearFirmware();
    await choose();
    expect(page.firmwareFile).toBe(file);
    expect(page.state).toBe('idle');
    expect(page.progress).toBe(0);
  });

  it('does not attribute a rejection to a different endpoint after a manual edit', async () => {
    const { page } = fixture();
    const done = page.upload();
    const current = ControlledRequest.last;
    current.status = 400;
    current.responseText = 'rejected by first target';
    current.onload!();
    await done;
    expect(page.state).toBe('error');
    expect(page.statusDetail).toContain('400');
    page.host = 'other.invalid';
    page.connectionEdited(true);
    expect(page.state).toBe('idle');
    expect(page.progress).toBe(0);
    expect(page.statusDetail).toBe('');
    expect(ControlledRequest.last).toBe(current);
  });

  it('resets stale transfer progress when switching to discovery', async () => {
    const { page } = fixture();
    const done = page.upload();
    ControlledRequest.last.complete();
    await done;
    await page.startDiscovery(); // Browser has no discovery plugin.
    expect(page.state).toBe('error');
    expect(page.statusMessage).toBe('自动发现不可用');
    expect(page.progress).toBe(0);
  });

  for (const outcome of ['cancel', 'timeout'] as const) {
    it(`keeps the ${outcome} warning after editing the target and replacing the file`, async () => {
      const { page } = fixture();
      const done = page.upload();
      const current = ControlledRequest.last;
      if (outcome === 'cancel') page.cancelUpload();
      current.ontimeout!();
      await done;
      page.toggleHttps();
      page.clearFirmware();
      const files = [new File(['updated'], 'other.bin')];
      await page.chooseFirmware({ target: { files, value: '' } } as unknown as Event);
      expect(page.statusDetail).toMatch(/核对.*上次目标设备.*版本/);
      expect(page.progress).toBe(0);
      expect(ControlledRequest.last).toBe(current);
    });
  }

  it('a 200 resolved just before cancellation cannot overwrite the cancelled outcome', async () => {
    const { page } = fixture();
    const done = page.upload();
    const request = ControlledRequest.last;
    request.complete(); // Resolve uploadBrowser, but do not run upload's continuation yet.
    page.cancelUpload();
    expect(request.abort).toHaveBeenCalledTimes(1);
    const cancelled = { state: page.state, message: page.statusMessage, detail: page.statusDetail, progress: page.progress };
    await done;
    expect({ state: page.state, message: page.statusMessage, detail: page.statusDetail, progress: page.progress }).toEqual(cancelled);
    expect(page.state).not.toBe('success');
    expect(page.isBusy).toBe(false);
  });

  for (const outcome of ['complete', 'fail'] as const) {
    it(`late ${outcome} and progress after cancel cannot replace its result`, async () => {
      const { page } = fixture();
      const done = page.upload();
      const request = ControlledRequest.last;
      request.progress();
      page.cancelUpload();
      const cancelled = { state: page.state, message: page.statusMessage, detail: page.statusDetail, progress: page.progress };
      request.progress();
      request[outcome]();
      await done;
      expect({ state: page.state, message: page.statusMessage, detail: page.statusDetail, progress: page.progress }).toEqual(cancelled);
      expect(page.state).not.toBe('success');
      expect(page.isBusy).toBe(false);
    });
  }

  it('cancelling an already dispatched upload describes an unconfirmed device result', async () => {
    const { page } = fixture();
    const done = page.upload();
    const request = ControlledRequest.last;
    expect(request.sent).toBe(true);
    page.cancelUpload();
    const text = `${page.statusMessage} ${page.statusDetail}`;
    request.fail();
    await done;
    expect(text).not.toContain('设备不会启用');
    expect(text).toMatch(/待核|未知|无法确认|不能确认|需.*核对/);
    expect(page.state).not.toBe('success');
  });

  it('a retired transfer cannot release the next upload or change its progress', async () => {
    const { page } = fixture();
    const first = page.upload();
    const prior = ControlledRequest.last;
    page.cancelUpload();
    const second = page.upload();
    const current = ControlledRequest.last;
    expect(current).not.toBe(prior);
    const progress = page.progress;
    prior.progress(); prior.complete();
    await first;
    expect(page.state).toBe('uploading');
    expect(page.progress).toBe(progress);
    expect(page.canCancelUpload).toBe(true);
    current.complete(); await second;
    expect(page.state).toBe('success');
    expect(page.statusMessage).not.toContain('升级完成');
  });

  it('does not start native HTTP after leaving the page during the file read', async () => {
    const { page } = fixture();
    Object.defineProperty(page, 'isNative', { value: true });
    let finish!: () => void;
    vi.stubGlobal('FileReader', class {
      result = 'data:application/octet-stream;base64,AQID';
      onload?: () => void;
      readAsDataURL() { finish = () => this.onload?.(); }
    });
    request.mockReset().mockRejectedValue(Error('unexpected request'));
    const done = page.upload();
    page.ngOnDestroy();
    finish();
    await done;
    expect(request).not.toHaveBeenCalled();
    expect(page.canUpload).toBe(false);
  });

  it('reports an unknown device result on timeout instead of recommending another transfer', async () => {
    const { page } = fixture();
    const done = page.upload();
    ControlledRequest.last.ontimeout!();
    await done;
    expect(page.state).toBe('error');
    expect(page.statusMessage + page.statusDetail).toMatch(/待核|未知|无法确认|不能确认|需.*核对/);
  });

  for (const outcome of ['complete', 'fail'] as const) {
    it(`late ${outcome} and progress after destroy do not update the retired page`, async () => {
      const { page, changes } = fixture();
      const done = page.upload();
      const request = ControlledRequest.last;
      page.ngOnDestroy();
      expect(request.abort).toHaveBeenCalledTimes(1);
      const retired = { state: page.state, message: page.statusMessage, detail: page.statusDetail, progress: page.progress };
      changes.mockClear();
      request.progress();
      request[outcome]();
      await done;
      expect({ state: page.state, message: page.statusMessage, detail: page.statusDetail, progress: page.progress }).toEqual(retired);
      expect(changes).not.toHaveBeenCalled();
    });
  }
});
