import { BehaviorSubject, Subject } from 'rxjs';
import { waitForTaskPageBootstrap } from './task-page-bootstrap';

function fixture() {
  const data = { auth: null as { uuid: string } | null, sessionEpoch: 0,
    authRestoreCompleted: new BehaviorSubject(false), initCompleted: new BehaviorSubject(false),
    authDataChanged: new Subject<void>(), userLoadError: new BehaviorSubject<unknown>(null),
    deviceLoadError: new BehaviorSubject<unknown>(null) };
  const controller = new AbortController();
  const ready = () => { data.auth = { uuid: 'owner' }; data.sessionEpoch++;
    data.authDataChanged.next(); data.authRestoreCompleted.next(true); data.initCompleted.next(true); };
  return { data, controller, ready, run: () => waitForTaskPageBootstrap(data as any, controller.signal, () => 'local') };
}

describe('task cold-page bootstrap', () => {
  afterEach(() => vi.useRealTimers());
  it('waits for restored account and inventory, without an artificial delay', async () => {
    const f = fixture(), completed = vi.fn(), pending = f.run().then(completed);
    f.data.auth = { uuid: 'owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
    f.data.authRestoreCompleted.next(true); await Promise.resolve();
    expect(completed).not.toHaveBeenCalled();
    f.data.initCompleted.next(true); await pending; expect(completed).toHaveBeenCalledTimes(1);
    expect(f.data.authDataChanged.observed).toBe(false);
  });
  it('does not adopt a second account while inventory loads', async () => {
    const f = fixture(), pending = f.run();
    f.data.auth = { uuid: 'owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
    f.data.auth = { uuid: 'other' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
    await expect(pending).rejects.toThrow('TASK_ACCOUNT_CHANGED');
  });
  it('does not adopt a new epoch of the restored account', async () => {
    const f = fixture(), pending = f.run();
    f.data.auth = { uuid: 'owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
    f.data.sessionEpoch++; f.data.authDataChanged.next();
    await expect(pending).rejects.toThrow('TASK_ACCOUNT_CHANGED');
  });
  it('settles cancellation and removes subscriptions before initialization completes', async () => {
    const f = fixture(), pending = f.run(); f.controller.abort();
    await expect(pending).rejects.toThrow(); f.ready();
    expect(f.data.initCompleted.observed).toBe(false);
  });
  it('rejects signed-out restoration', async () => {
    const f = fixture(), pending = f.run(); f.data.authRestoreCompleted.next(true);
    await expect(pending).rejects.toThrow('TASK_ACCOUNT_CHANGED');
  });
  it('fails inventory loading instead of querying a stale catalog', async () => {
    const f = fixture(), pending = f.run(); f.data.deviceLoadError.next(new Error('offline'));
    await expect(pending).rejects.toThrow('TASK_CONTEXT_UNAVAILABLE');
  });
  it('has a bounded failure wait and cleans up', async () => {
    vi.useFakeTimers(); const f = fixture(), pending = f.run();
    const rejected = expect(pending).rejects.toThrow('TASK_CONTEXT_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(15000); await rejected;
    expect(f.data.authDataChanged.observed).toBe(false);
  });
});
