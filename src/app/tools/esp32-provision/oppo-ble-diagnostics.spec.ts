import { describe, expect, it, vi } from 'vitest';
import { OppoBleDiagnostics } from './oppo-ble-diagnostics';

describe('OPPO BLE diagnostic observer', () => {
  it('connects once, accepts the matching native envelope only and never exposes identifiers', async () => {
    const observer = new OppoBleDiagnostics();
    let emit!: (value: unknown) => void;
    const remove = vi.fn(async () => {});
    await observer.listen(async callback => { emit = callback; return { remove }; }, () => {});
    const connect = vi.fn(async (operationId?: string) => {
      expect(operationId).toMatch(/^[0-9a-f-]{36}$/);
      const event = { operationId, phase: 'connect', outcome: 'success', elapsedMs: 37 };
      emit({ ...event, operationId: 'wrong' });
      emit({ ...event, raw: 'rejected' });
      emit(event);
      emit(event);
      return 'selected';
    });
    await expect(observer.observe(connect)).resolves.toBe('selected');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(observer.nativeEvents).toEqual([{ attemptId: 1, phase: 'connect', outcome: 'success', nativeElapsedMs: 37 }]);
    expect(observer.jsEvents).toHaveLength(1);
    observer.close();
    await Promise.resolve();
    expect(remove).toHaveBeenCalledOnce();
    expect(observer.nativeEvents).toEqual([]);
    expect(observer.jsEvents).toEqual([]);
  });

  it('preserves failures and options on a legacy bridge and never reads raw error getters', async () => {
    const observer = new OppoBleDiagnostics();
    await observer.listen(async () => { throw Error('unsupported'); }, () => {});
    const getter = vi.fn(() => 'private');
    const error = Object.defineProperty({ code: 'unknown-raw-error' }, 'message', { get: getter });
    const failed = vi.fn(async () => { throw error; });
    await expect(observer.observe(failed)).rejects.toBe(error);
    expect(failed).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(observer.jsEvents[0]).toMatchObject({ phase: 'connect', outcome: 'failure', code: 'OTHER' });
    expect(getter).not.toHaveBeenCalled();
  });

  it('retires pending callbacks and late listener handles without stalling connection', async () => {
    const observer = new OppoBleDiagnostics(), remove = vi.fn(async () => {});
    let finish!: () => void;
    const pending = observer.listen(() => new Promise(resolve => { finish = () => resolve({ remove }); }), () => {});
    const work = observer.observe(async () => { observer.close(); return 'ok'; });
    await expect(work).resolves.toBe('ok');
    finish();
    await pending;
    expect(remove).toHaveBeenCalledOnce();
    expect(observer.jsEvents).toEqual([]);
  });

  it.each(['WIFIPROV_CONNECT_FAILED', 'WIFIPROV_CONNECT_TIMEOUT', 'WIFIPROV_CONNECT_LOST',
    'WIFIPROV_PERMISSION_REQUIRED', 'WIFIPROV_SERVICE_REQUIRED', 'WIFIPROV_OPERATION_CANCELLED'])(
    'keeps only the known %s rejection when there is no native observation', async code => {
      const observer = new OppoBleDiagnostics();
      const getter = vi.fn(() => 'private');
      const error = Object.defineProperty({ code, device: 'private' }, 'message', { get: getter });
      const connect = vi.fn(async () => { throw error; });
      await expect(observer.observe(connect)).rejects.toBe(error);
      expect(connect).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(observer.jsEvents).toEqual([{ attemptId: 1, phase: 'connect', outcome: 'failure',
        elapsedMs: expect.any(Number), code }]);
      expect(observer.nativeEvents).toEqual([]);
      expect(getter).not.toHaveBeenCalled();
    });

  it('does not use a getter or a matching prefix as a bridge failure code', async () => {
    const observer = new OppoBleDiagnostics();
    const getter = vi.fn(() => 'WIFIPROV_CONNECT_TIMEOUT');
    for (const error of [Object.defineProperty({}, 'code', { get: getter }), { code: 'WIFIPROV_CONNECT_FAILED_private' }]) {
      await expect(observer.observe(async () => { throw error; })).rejects.toBe(error);
    }
    expect(observer.jsEvents.map(e => e.code)).toEqual(['OTHER', 'OTHER']);
    expect(getter).not.toHaveBeenCalled();
  });
});
