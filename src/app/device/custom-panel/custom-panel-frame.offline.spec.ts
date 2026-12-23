import { TestBed } from '@angular/core/testing';
import { CustomPanelFrameComponent } from './custom-panel-frame.component';

describe('custom panel offline recovery', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('bounds a shared stalled read, hides raw failures and allows an explicit retry', async () => {
    await TestBed.configureTestingModule({ imports: [CustomPanelFrameComponent] }).compileComponents();
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let late!: (value: unknown) => void;
    const fetchRuntime = vi.fn()
      .mockImplementationOnce((_url, options) => {
        signal = options.signal;
        return Promise.resolve({ ok: true, json: () => new Promise(resolve => late = resolve) });
      })
      .mockRejectedValueOnce(new Error('NETWORK_DOWN /private/resource?key=private'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ styles: '', script: '/*current*/' }) });
    vi.stubGlobal('fetch', fetchRuntime);
    const create = () => {
      const fixture = TestBed.createComponent(CustomPanelFrameComponent);
      fixture.componentRef.setInput('document', { version: 1, theme: 'natural', html: '<p>Offline</p>' });
      fixture.detectChanges();
      return fixture;
    };
    const first = create(), second = create();
    expect(fetchRuntime).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(signal?.aborted).toBe(true);
    for (const fixture of [first, second]) {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[role="status"]').textContent).toContain('重新加载');
      expect(fixture.nativeElement.querySelector('iframe')).toBeNull();
    }
    first.nativeElement.querySelector('button').click();
    await vi.advanceTimersByTimeAsync(0);
    first.detectChanges();
    expect(first.componentInstance.error).toContain('暂时无法打开面板');
    expect(first.nativeElement.textContent).not.toMatch(/NETWORK_DOWN|private/);
    await first.componentInstance.prepare();
    late({ styles: '', script: '/*obsolete*/' });
    await vi.advanceTimersByTimeAsync(0);
    first.detectChanges();
    const src = first.nativeElement.querySelector('iframe').srcdoc;
    expect(src).toContain('/*current*/');
    expect(src).not.toContain('/*obsolete*/');
    expect(fetchRuntime).toHaveBeenCalledTimes(3);
    expect(second.componentInstance.source).toBeUndefined();
    expect(first.componentInstance.error).toBe('');
  });
});
