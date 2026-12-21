import { describe, expect, it } from 'vitest';
import { webcrypto } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';

type WriteMethod = 'write' | 'writeWithoutResponse';
type Boundary = 'current' | 'expired-before-queue' | 'expired-after-queue' | 'disconnected-after-queue';
type Outcome = { ok: true } | { ok: false; code: string };

const requireInstalled = createRequire(import.meta.url);
const projectRoot = resolve(process.cwd());
const sourceRoot = resolve(projectRoot, 'src');
const transportFile = resolve(sourceRoot, 'app/core/device-v2/ble-direct/transport.ts');
const coreFile = requireInstalled.resolve('@capacitor/core');
const bleFile = requireInstalled.resolve('@capacitor-community/bluetooth-le');
const ts = requireInstalled('typescript') as typeof import('typescript');

// Each case gets an isolated native Capacitor global, module cache, BleClient
// queue and native acquisition registry. Neither registerPlugin nor BleClient
// is mocked. The real proxy runs for connection and cleanup. The task adapter
// must share the original queue and dispatch only while its guard is current.
// Only nativePromise/nativeCallback are synthetic hardware endpoints. The App
// TS modules are transpiled unchanged in RAM; no extracted/reimplemented send
// method, private-state seeding, package mock, global timer or Promise patch.
function nativeBoundaryFixture(method: WriteMethod, platform: 'android' | 'ios' = 'android') {
  let now = 0;
  let callbackSequence = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const listeners = new Map<string, { eventName: string; callback: (event: unknown) => void }>();
  const writes: Array<{ method: WriteMethod; at: number; value: unknown; timeout: unknown }> = [];
  const actions: string[] = [];
  const modules = new Map<string, { exports: any }>();
  // Preserve Node Buffer's constructor relationship even under a JSDOM runner.
  const Bytes = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  const service = '5f6d0001-3f5b-4e4f-9f4d-626c696e6b32';
  const receive = '5f6d0002-3f5b-4e4f-9f4d-626c696e6b32';
  const transmit = '5f6d0003-3f5b-4e4f-9f4d-626c696e6b32';
  const promiseMethods = ['initialize', 'connect', 'disconnect', 'getServices',
    'discoverServices', 'startNotifications', 'stopNotifications', 'removeListener',
    'write', 'writeWithoutResponse'];
  const realm = createContext({
    console, Buffer, Uint8Array: Bytes, ArrayBuffer, DataView,
    TextEncoder, TextDecoder, AbortController, crypto: webcrypto,
    performance: { now: () => now },
    setTimeout(callback: () => void, delay?: number) {
      const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay);
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer: ReturnType<typeof setTimeout>) {
      timers.delete(timer);
      clearTimeout(timer);
    },
    ...(platform === 'android' ? { androidBridge: {} } : { webkit: { messageHandlers: { bridge: {} } } }),
    Capacitor: {
      PluginHeaders: [{ name: 'BluetoothLe', methods: [
        ...promiseMethods.map(name => ({ name, rtype: 'promise' })),
        { name: 'addListener', rtype: 'callback' },
      ] }],
      async nativePromise(plugin: string, action: string, options: any) {
        if (plugin !== 'BluetoothLe') throw Error('UNEXPECTED_NATIVE_PLUGIN');
        actions.push(action);
        switch (action) {
          case 'initialize':
          case 'connect':
          case 'disconnect':
          case 'discoverServices':
          case 'startNotifications':
          case 'stopNotifications':
            return {};
          case 'removeListener':
            listeners.delete(options.callbackId);
            return {};
          case 'getServices':
            return { services: [{ uuid: service, characteristics: [
              { uuid: receive, properties: { [method]: true } },
              { uuid: transmit, properties: { notify: true } },
            ] }] };
          case 'write':
          case 'writeWithoutResponse':
            // Deliberately accept at the hardware endpoint. A fake guard here
            // would hide the production proxy gap this regression exercises.
            // Count entry before reading options: even a future lazy getter
            // throwing inside this synthetic bridge must not hide dispatch.
            writes.push({ method: action, at: now, value: undefined, timeout: undefined });
            writes[writes.length - 1].value = options.value;
            writes[writes.length - 1].timeout = options.timeout;
            return {};
          default:
            throw Error('UNEXPECTED_NATIVE_METHOD');
        }
      },
      nativeCallback(plugin: string, action: string, options: any, callback: (event: unknown) => void) {
        if (plugin !== 'BluetoothLe' || action !== 'addListener') throw Error('UNEXPECTED_NATIVE_CALLBACK');
        const id = String(++callbackSequence);
        listeners.set(id, { eventName: options.eventName, callback });
        return id;
      },
    },
  });

  function loadSource(filename: string): any {
    const cached = modules.get(filename);
    if (cached) return cached.exports;
    if (filename !== coreFile && filename !== bleFile) {
      const within = relative(sourceRoot, filename);
      if (isAbsolute(within) || within === '..' || within.startsWith('../') || within.startsWith('..\\')) {
        throw Error('SOURCE_OUTSIDE_APP');
      }
    }
    const module = { exports: {} };
    modules.set(filename, module);
    const original = readFileSync(filename, 'utf8');
    const source = filename.endsWith('.ts') ? ts.transpileModule(original, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        useDefineForClassFields: false, experimentalDecorators: true,
      },
    }).outputText : original;
    const factory = runInContext('(function(exports,require,module,__filename,__dirname){\n' + source + '\n})', realm, { filename });
    factory(module.exports, (id: string) => {
      if (id === '@capacitor/core') return loadSource(coreFile);
      if (id === '@capacitor-community/bluetooth-le') return loadSource(bleFile);
      if (!id.startsWith('.')) throw Error('UNEXPECTED_SOURCE_DEPENDENCY');
      const base = resolve(dirname(filename), id);
      const child = [base + '.ts', resolve(base, 'index.ts')].find(candidate => {
        try { return statSync(candidate).isFile(); } catch { return false; }
      });
      if (!child) throw Error('SOURCE_DEPENDENCY_MISSING');
      return loadSource(child);
    }, module, filename, dirname(filename));
    return module.exports;
  }

  const production = loadSource(transportFile) as typeof import('./transport');
  const core = loadSource(coreFile) as typeof import('@capacitor/core');
  const ble = loadSource(bleFile) as typeof import('@capacitor-community/bluetooth-le');
  const link = new production.CapacitorBleDirectRecordLink();
  return {
    link, actions, writes,
    disableQueue: () => ble.BleClient.disableQueue(),
    removeWriteHeader() {
      const header = realm['Capacitor'].PluginHeaders[0];
      header.methods = header.methods.filter((item: { name: string }) => item.name !== method);
    },
    now: (value: number) => { now = value; },
    clock: () => now,
    bytes: () => Bytes.of(1, 2, 3), // One actual ATT20 fragment; no pacing timer.
    async connect() {
      expect(core.Capacitor.getPlatform()).toBe(platform);
      await link.connect({ device: { deviceId: 'native-boundary-test' }, profile: {
        mode: 2, wireVersion: 3, capabilities: 0x51, modeLocator: Bytes.of(1, 2, 3, 4, 5, 6, 7, 8),
      } });
      expect(actions.filter(action => action === 'connect')).toHaveLength(1);
      expect(actions).toContain('startNotifications');
    },
    async dispose() {
      try { await link.disconnect(); }
      finally {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        // Discard only this isolated synthetic native bridge's listeners.
        listeners.clear();
      }
    },
  };
}

async function exerciseBoundary(method: WriteMethod, boundary: Boundary, platform: 'android' | 'ios' = 'android') {
  const fixture = nativeBoundaryFixture(method, platform);
  let closing: Promise<void> | undefined;
  let guardReads = 0;
  let readsAtChange: number | undefined;
  let changeCompleted = false;
  const guard = () => {
    guardReads += 1;
    if (fixture.clock() >= 3_000) throw Error('TASK_DEADLINE_EXPIRED');
  };
  const expire = () => {
    readsAtChange = guardReads;
    fixture.now(3_001);
    changeCompleted = true;
  };
  try {
    await fixture.connect();
    fixture.now(2_999);
    if (boundary === 'expired-before-queue') queueMicrotask(expire);
    const sending = fixture.link.sendRecord(fixture.bytes(), 1, guard);
    // Observe rejection immediately; the injected close must not produce an
    // unhandled send rejection while its actual BleClient queue is settling.
    const settled = sending.then<Outcome, Outcome>(() => ({ ok: true }), error => ({
      ok: false, code: typeof error?.message === 'string' ? error.message : 'UNKNOWN',
    }));
    if (boundary === 'expired-after-queue') queueMicrotask(expire);
    if (boundary === 'disconnected-after-queue') queueMicrotask(() => {
      readsAtChange = guardReads;
      // Public production close retires the actual generation synchronously;
      // native cleanup then waits in the unchanged plugin queue behind write.
      closing = fixture.link.disconnect();
      void closing.catch(() => undefined);
      changeCompleted = true;
    });
    const outcome = await settled;
    if (closing) await closing;
    if (boundary === 'current') {
      expect(outcome).toEqual({ ok: true });
      expect(fixture.writes).toHaveLength(1);
      expect(fixture.writes[0]).toMatchObject({ method, at: 2_999, timeout: 1 });
      expect(fixture.writes[0].value).toMatch(/^[0-9a-f]+010203$/);
      expect(guardReads).toBeGreaterThanOrEqual(2);
    } else {
      expect(changeCompleted).toBe(true);
      if (boundary === 'expired-before-queue') expect(readsAtChange).toBe(1);
      else expect(readsAtChange).toBeGreaterThanOrEqual(2); // In the BLE queue, before native dispatch.
      // Late JS rejection cannot undo native dispatch. Keep this assertion
      // even if a later owner/deadline check already rejects the send Promise.
      expect(fixture.actions.filter(action => action === 'write' || action === 'writeWithoutResponse')).toEqual([]);
      expect(fixture.writes).toEqual([]);
      expect(outcome).toEqual({ ok: false, code: boundary === 'disconnected-after-queue'
        ? 'BLE_DIRECT_NOT_CONNECTED' : 'TASK_DEADLINE_EXPIRED' });
    }
  } finally {
    try { if (closing) await closing; }
    finally { await fixture.dispose(); }
  }
}

describe('Capacitor nativePromise task dispatch boundary', () => {
  for (const method of ['write', 'writeWithoutResponse'] as const) {
    it(`${method}: dispatches one current record to the Android bridge`, async () => {
      await exerciseBoundary(method, 'current');
    });
    it(`${method}: dispatches current records on iOS and blocks expired ones`, async () => {
      await exerciseBoundary(method, 'current', 'ios');
      await exerciseBoundary(method, 'expired-after-queue', 'ios');
    });
    for (const fault of ['missing-header', 'disabled-queue'] as const) {
      it(`${method}: never falls back to an unchecked write on ${fault}`, async () => {
        const fixture = nativeBoundaryFixture(method);
        try {
          await fixture.connect();
          if (fault === 'missing-header') fixture.removeWriteHeader();
          else fixture.disableQueue();
          await expect(fixture.link.sendRecord(fixture.bytes(), 1, () => undefined))
            .rejects.toThrow(fault === 'missing-header' ? 'BLE_DIRECT_NATIVE_WRITE_UNAVAILABLE' : 'BLE_DIRECT_QUEUE_UNAVAILABLE');
          expect(fixture.writes).toEqual([]);
        } finally {
          await fixture.dispose();
        }
      });
    }
    it(`${method}: rejects expiry before the actual BleClient queue turn`, async () => {
      await exerciseBoundary(method, 'expired-before-queue');
    });
    it(`${method}: must not dispatch when the final proxy microtask crosses the task deadline`, async () => {
      await exerciseBoundary(method, 'expired-after-queue');
    });
    it(`${method}: must not dispatch after the owner disconnects in the final proxy microtask`, async () => {
      await exerciseBoundary(method, 'disconnected-after-queue');
    });
  }
});
