import { describe, expect, it, vi } from 'vitest';
import { waitForWiFiProvWebNetwork } from './wifiprov-web-network';

function fixture(online: boolean | undefined = false) {
  const controller = new AbortController(), events = new EventTarget(), assertCurrent = vi.fn();
  const removed = vi.spyOn(events, 'removeEventListener');
  const network = { online: () => online, events };
  return { controller, events, assertCurrent, removed, network,
    setOnline: (value: boolean | undefined) => { online = value; },
    start: () => waitForWiFiProvWebNetwork(controller.signal, assertCurrent, network) };
}

describe('post-owner WebView network scheduling', () => {
  it.each([true, undefined])('does not add a delay or a network probe for online evidence %s', async online => {
    const f = fixture(true); f.setOnline(online); await f.start();
    expect(f.assertCurrent).toHaveBeenCalledOnce();
    expect(f.removed).toHaveBeenCalledWith('online', expect.any(Function));
  });

  it('waits for actual online evidence, not a spurious event, and releases its listener', async () => {
    const f = fixture(), done = vi.fn(), work = f.start().then(done);
    f.events.dispatchEvent(new Event('online')); await Promise.resolve(); expect(done).not.toHaveBeenCalled();
    f.setOnline(true); f.events.dispatchEvent(new Event('online')); await work;
    expect(done).toHaveBeenCalledOnce();
    const calls = f.assertCurrent.mock.calls.length;
    f.events.dispatchEvent(new Event('online')); expect(f.assertCurrent).toHaveBeenCalledTimes(calls);
  });

  it('stops on the caller deadline or page cancellation without waiting for a network event', async () => {
    const f = fixture(), work = f.start(); f.controller.abort();
    await expect(work).rejects.toMatchObject({ code: 'WIFIPROV_OPERATION_CANCELLED' });
    expect(f.removed).toHaveBeenCalledOnce();
    f.setOnline(true); f.events.dispatchEvent(new Event('online')); expect(f.assertCurrent).toHaveBeenCalledOnce();
  });

  it('does not let an already aborted signal proceed even when online', async () => {
    const f = fixture(true); f.controller.abort();
    await expect(f.start()).rejects.toMatchObject({ code: 'WIFIPROV_OPERATION_CANCELLED' });
    expect(f.assertCurrent).not.toHaveBeenCalled(); expect(f.removed).toHaveBeenCalledOnce();
  });

  it('rechecks the original account/context before accepting the network event', async () => {
    const f = fixture(), work = f.start(), changed = Error('context changed');
    f.assertCurrent.mockImplementation(() => { throw changed; });
    f.setOnline(true); f.events.dispatchEvent(new Event('online'));
    await expect(work).rejects.toBe(changed); expect(f.removed).toHaveBeenCalledOnce();
  });

  it('does not silently bypass a known offline state without an event source', async () => {
    await expect(waitForWiFiProvWebNetwork(new AbortController().signal, () => undefined,
      { online: () => false })).rejects.toThrow('WIFIPROV_NETWORK_STATE_UNCONFIRMED');
  });
});
