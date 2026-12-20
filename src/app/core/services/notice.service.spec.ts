import { TestBed } from '@angular/core/testing';
import { AlertController, LoadingController, ToastController } from '@ionic/angular/standalone';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoticeService } from './notice.service';
import { TipService } from './tip.service';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function loading() {
  return {
    present: vi.fn(async (): Promise<void> => {}),
    dismiss: vi.fn(async () => true),
    remove: vi.fn(),
  };
}

function setup() {
  const create = vi.fn(async (_options: unknown) => loading());
  const toast = vi.fn(), tip = vi.fn();
  TestBed.configureTestingModule({ providers: [
    NoticeService,
    { provide: LoadingController, useValue: { create } },
    { provide: ToastController, useValue: { create: toast } },
    { provide: AlertController, useValue: {} },
    { provide: TipService, useValue: { show: tip } },
  ] });
  return { notice: TestBed.inject(NoticeService), create, toast, tip };
}

describe('NoticeService loading overlays', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['login', 'connect', 'load'])('only hides the %s spinner at ten seconds without reporting failure', async content => {
    const { notice, create, toast, tip } = setup();
    const layer = loading();
    create.mockResolvedValueOnce(layer);
    await notice.showLoading(content);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(layer.dismiss).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(layer.dismiss).toHaveBeenCalledOnce();
    expect(toast).not.toHaveBeenCalled();
    expect(tip).not.toHaveBeenCalled();
    await notice.hideLoading();
    expect(layer.dismiss).toHaveBeenCalledOnce();
  });

  it.each(['wechatBinding', 'cancelAccount', 'sendingCode'])('does not time out %s while waiting for confirmation', async content => {
    const { notice, create, toast, tip } = setup();
    const layer = loading();
    create.mockResolvedValueOnce(layer);
    await notice.showLoading(content);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(layer.dismiss).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(tip).not.toHaveBeenCalled();
    await notice.hideLoading();
    expect(layer.dismiss).toHaveBeenCalledOnce();
  });

  it('ignores a dequeued timer after replacement, keeping the new timer intact', async () => {
    const { notice, create } = setup();
    const first = loading(), next = loading();
    create.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const timers = vi.spyOn(window, 'setTimeout');
    await notice.showLoading('login');
    const stale = timers.mock.calls.find(([, delay]) => delay === 10_000)![0] as () => void;
    await notice.showLoading('load');
    stale();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(first.dismiss).toHaveBeenCalledOnce();
    expect(next.dismiss).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(next.dismiss).toHaveBeenCalledOnce();
  });

  it('removes an overlay created after hide without presenting it or taking over its replacement', async () => {
    const { notice, create } = setup();
    const late = deferred<ReturnType<typeof loading>>(), first = loading(), next = loading();
    create.mockReturnValueOnce(late.promise).mockResolvedValueOnce(next);
    const opening = notice.showLoading('login');
    await vi.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledOnce();
    await notice.hideLoading();
    await notice.showLoading('wechatBinding');
    late.resolve(first);
    await opening;
    expect(first.present).not.toHaveBeenCalled();
    expect(first.remove).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(next.dismiss).not.toHaveBeenCalled();
    await notice.hideLoading();
    expect(next.dismiss).toHaveBeenCalledOnce();
  });

  it('dismisses only the late presentation and never arms its stale timeout', async () => {
    const { notice, create } = setup();
    const late = deferred<void>(), first = loading(), next = loading();
    first.present.mockReturnValueOnce(late.promise);
    create.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const opening = notice.showLoading('connect');
    await vi.advanceTimersByTimeAsync(0);
    expect(first.present).toHaveBeenCalledOnce();
    await notice.showLoading('wechatBinding');
    late.resolve();
    await opening;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.dismiss).toHaveBeenCalledOnce();
    expect(next.dismiss).not.toHaveBeenCalled();
    await notice.hideLoading();
    expect(next.dismiss).toHaveBeenCalledOnce();
  });

  it('supersedes a show still waiting for the previous dismissal', async () => {
    const { notice, create } = setup();
    const done = deferred<boolean>(), first = loading(), next = loading();
    first.dismiss.mockReturnValueOnce(done.promise);
    create.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    await notice.showLoading('login');
    const superseded = notice.showLoading('connect');
    await notice.showLoading('wechatBinding');
    done.resolve(true);
    await superseded;
    expect(create).toHaveBeenCalledTimes(2);
    expect(first.dismiss).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(next.dismiss).not.toHaveBeenCalled();
  });

  it('does not let late timeout cleanup clobber a fresh request if dismissal fails', async () => {
    const { notice, create } = setup();
    const done = deferred<boolean>(), first = loading(), next = loading();
    first.dismiss.mockReturnValueOnce(done.promise);
    create.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    await notice.showLoading('load');
    await vi.advanceTimersByTimeAsync(10_000);
    await notice.showLoading('login');
    done.reject(new Error('detached'));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.remove).toHaveBeenCalledOnce();
    expect(next.dismiss).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(next.dismiss).toHaveBeenCalledOnce();
  });

  it('cleans up a failed presentation and preserves its error for the active caller', async () => {
    const { notice, create } = setup();
    const failed = loading();
    failed.present.mockRejectedValueOnce(new Error('presentation failed'));
    create.mockResolvedValueOnce(failed);
    await expect(notice.showLoading('login')).rejects.toThrow('presentation failed');
    expect(failed.remove).toHaveBeenCalledOnce();
    await notice.hideLoading();
    expect(failed.dismiss).not.toHaveBeenCalled();
  });

  it('retires an unfinished creation on destruction without turning it into an operation failure', async () => {
    const { notice, create } = setup();
    const late = deferred<ReturnType<typeof loading>>();
    create.mockReturnValueOnce(late.promise);
    const opening = notice.showLoading('login');
    await vi.advanceTimersByTimeAsync(0);
    TestBed.resetTestingModule();
    late.reject(new Error('service retired'));
    await expect(opening).resolves.toBeUndefined();
  });
});
