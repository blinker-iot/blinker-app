import 'zone.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WifiOtaPage } from './wifi-ota.page';
const request = vi.hoisted(() => vi.fn());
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
