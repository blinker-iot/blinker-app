import type { PluginListenerHandle } from '@capacitor/core';
import { NativePhaseAdapter } from '../../core/device-v2/ble-direct/native-phase-adapter';
import { BlePhaseDiagnostics } from '../../core/device-v2/ble-direct/phase-diagnostics';

type Listen = (onEvent: (event: unknown) => void) => Promise<PluginListenerHandle>;

/** Optional observer of an existing connection. Never discover, connect, retry or take a lease here. */
export class OppoBleDiagnostics {
  private native = new NativePhaseAdapter(true);
  private js = new BlePhaseDiagnostics(true);
  private listener?: PluginListenerHandle;
  private epoch = 0;

  get nativeEvents() { return this.native.snapshot(); }
  get jsEvents() { return this.js.snapshot(); }

  async listen(register: Listen, render: () => void): Promise<void> {
    const epoch = ++this.epoch;
    try {
      const listener = await register(event => {
        if (this.epoch !== epoch || !this.native.accept(event)) return;
        try { render(); } catch { /* Diagnostic rendering is optional. */ }
      });
      if (this.epoch !== epoch) await listener.remove();
      else this.listener = listener;
    } catch { /* Older bridges without native phase events still get JS timing. */ }
  }

  async observe<T>(connect: (operationId?: string) => Promise<T>): Promise<T> {
    const js = this.js, native = this.native;
    const attempt = js.begin();
    let operationId: string | undefined;
    try {
      if (this.listener && attempt) {
        const id = crypto.randomUUID();
        if (native.bind(id, attempt)) operationId = id;
      }
    } catch { /* Preserve original options if UUID support is unavailable. */ }
    try {
      const result = await connect(operationId);
      js.record(attempt, 'connect', 'success');
      return result;
    } catch (error) {
      js.record(attempt, 'connect', 'failure', error);
      throw error;
    } finally {
      if (operationId) native.retireOwned(operationId);
    }
  }

  clear(): void {
    this.native.retire();
    this.js.retire();
    this.native = new NativePhaseAdapter(true);
    this.js = new BlePhaseDiagnostics(true);
  }

  close(): void {
    this.epoch++;
    this.clear();
    const listener = this.listener;
    this.listener = undefined;
    if (listener) void Promise.resolve().then(() => listener.remove()).catch(() => undefined);
  }
}
