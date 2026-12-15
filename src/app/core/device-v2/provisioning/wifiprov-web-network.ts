interface WebNetwork {
  online(): boolean | undefined;
  events?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
}

const cancelled = () => Object.assign(Error('WIFIPROV_OPERATION_CANCELLED'), { code: 'WIFIPROV_OPERATION_CANCELLED' });

/** A scheduling hint after owner close, never proof of Cloud access or owner death.
 * The caller supplies the existing bounded observation signal and context fence.
 */
export function waitForWiFiProvWebNetwork(
  signal: AbortSignal, assertCurrent: () => void,
  network: WebNetwork = {
    online: () => typeof navigator === 'undefined' ? undefined : navigator.onLine,
    events: typeof window === 'undefined' ? undefined : window,
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener('abort', abort);
      network.events?.removeEventListener('online', check);
    };
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true; cleanup();
      if (error !== undefined) reject(error); else resolve();
    };
    const abort = () => finish(cancelled());
    const check = () => {
      if (settled) return;
      try {
        if (signal.aborted) throw cancelled();
        assertCurrent();
        // Missing browser evidence does not invent readiness: the real fenced
        // Cloud read still decides. Only a known offline WebView delays it.
        if (network.online() !== false) finish();
        else if (!network.events) throw Error('WIFIPROV_NETWORK_STATE_UNCONFIRMED');
      } catch (error) { finish(error); }
    };
    try {
      signal.addEventListener('abort', abort, { once: true });
      network.events?.addEventListener('online', check);
      check(); // Covers a network return during listener installation too.
    } catch (error) { finish(error); }
  });
}
