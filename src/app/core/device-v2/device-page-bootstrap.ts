import { Subscription } from 'rxjs';
import type { DataService } from '../services/data.service';

export function waitForDevicePageBootstrap(data: DataService, signal: AbortSignal,
  authority: () => string, codes: { changed: string; unavailable: string }): Promise<void> {
  const initialAuthority = authority(), initialEpoch = data.sessionEpoch;
  let account = data.auth?.uuid ? { id: data.auth.uuid, epoch: data.sessionEpoch } : undefined;
  return new Promise((resolve, reject) => {
    const subscriptions = new Subscription();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown) => {
      subscriptions.unsubscribe(); clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve();
    };
    const aborted = () => finish(signal.reason ?? new Error(codes.changed));
    const check = () => {
      if (signal.aborted) { aborted(); return; }
      const id = data.auth?.uuid;
      if (authority() !== initialAuthority || (account && (id !== account.id || data.sessionEpoch !== account.epoch))
        || (!account && !id && data.sessionEpoch !== initialEpoch)) {
        finish(new Error(codes.changed)); return;
      }
      // Adopt only the first restored account; later identity/epoch changes fail closed.
      if (!account && id) account = { id, epoch: data.sessionEpoch };
      if (data.authRestoreCompleted.value && !id) { finish(new Error(codes.changed)); return; }
      if (data.userLoadError?.value || data.deviceLoadError?.value) {
        finish(new Error(codes.unavailable)); return;
      }
      if (data.authRestoreCompleted.value && data.initCompleted.value) finish();
    };
    signal.addEventListener('abort', aborted, { once: true });
    timer = setTimeout(() => finish(new Error(codes.unavailable)), 15000);
    for (const source of [data.authRestoreCompleted, data.initCompleted, data.authDataChanged,
      data.userLoadError, data.deviceLoadError]) {
      if (!subscriptions.closed) subscriptions.add(source?.subscribe(check));
    }
    check();
  });
}
