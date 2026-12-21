import {
  BleCharacteristic,
  BleClient,
  BleDevice,
  BleService,
  BluetoothLe,
  ScanResult,
} from '@capacitor-community/bluetooth-le';
import { Capacitor } from '@capacitor/core';
import { bleScanner } from '../../bluetooth/scan';
import { BleBootstrapPriorityWindow, startBleBootstrapPriority } from './bootstrap-priority';
import { writeGuardedNativeFragment } from './guarded-native-write';

import {
  BleApplicationMode,
  BleModeProfile,
  BLINKER_BLE_RECEIVE_UUID,
  BLINKER_BLE_SERVICE_UUID,
  BLINKER_BLE_TRANSMIT_UUID,
  decodeBleModeProfile,
} from './wire';

const FRAGMENT_MAGIC = 0xb2;
const FRAGMENT_VERSION = 1;
const FRAGMENT_HEADER_SIZE = 4;
const GATT_PACKET_SIZE = 20;
const GATT_MAX_PACKET_SIZE = 244;
const MAX_RECORD_SIZE = 1048;
const GATT_INTER_FRAGMENT_DELAY_MS = 30;
const GATT_LARGE_PACKET_DELAY_MS = 10;
const GATT_ACK_TASK_WINDOW_MS = 10;
const GATT_MTU_PROBE_BUDGET_MS = 250;

// One subsequent acquisition uses ATT20 after an unknown larger-write result.
// This is bounded, process-local carrier advice, never a logical-device identity
// or a retry of the failed command. Reconnection still requires Method 2.
const baselinePacketHints = new Map<string, number>();
function rememberBaselinePacket(deviceId: string): void {
  const now = performance.now();
  for (const [id, expires] of baselinePacketHints) if (expires <= now) baselinePacketHints.delete(id);
  if (baselinePacketHints.size >= 16) baselinePacketHints.delete(baselinePacketHints.keys().next().value!);
  baselinePacketHints.set(deviceId, now + 300_000);
}

export interface BleDirectTarget {
  device: BleDevice;
  profile: BleModeProfile;
  rssi?: number;
}

export type BleDirectTargetMatcher = (
  target: BleDirectTarget,
) => boolean | Promise<boolean>;

// Family discovery is intentionally narrower than device identity. A scan
// result is Blinker only when both the frozen service UUID and the versioned
// service-data profile are valid. The profile never makes a Direct peripheral
// the caller's logical device; Method 2 still proves that relationship.
export function parseBlinkerAdvertisement(
  result: Pick<ScanResult, 'serviceData'>,
): BleModeProfile | undefined {
  const data = serviceData(result);
  if (!data) return undefined;
  try {
    return decodeBleModeProfile(data);
  } catch {
    return undefined;
  }
}

export interface BleDirectRecordLink {
  connect(target: BleDirectTarget): Promise<void>;
  waitForMode(
    mode: BleApplicationMode,
    timeoutMs?: number,
    matcher?: BleDirectTargetMatcher,
  ): Promise<BleDirectTarget>;
  // Only the authenticated typed task channel supplies the fragment guard.
  // The guard must also reject expiry or a changed owner between writes.
  sendRecord(record: Uint8Array, writeTimeoutMs?: number, assertAdminTaskCurrent?: () => void): Promise<void>;
  receiveRecord(timeoutMs?: number): Promise<Uint8Array>;
  // Carrier facts only. The client applies them after an authenticated Hello,
  // before creating the shared DirectSession receive loop.
  maxPacketSize?(): Promise<number>;
  preparePacketNegotiation?(size: number): void;
  applyPacketSize?(size: number): void;
  rememberPacketFallback?(): void;
  // Optional transport-local hint only; must never throw or delay readiness.
  finishBootstrap?(): void;
  disconnect(): Promise<void>;
  captureGeneration?(): () => void;
  captureRetirementOwner?(): BleDirectRetirementOwner;
}

export interface BleDirectRetirementOwner {
  assertOwned(): void;
  close(): Promise<void>;
}

// Identity is the native plugin's exact deviceId, not an account/logical id.
// Keep an acquisition occupied through late connect and unknown release.
interface NativeAcquisition {
  readonly deviceId: string;
  readonly key: string;
  connecting: boolean;
  connectSettled: Promise<void>;
  nativeConnectStarted: boolean;
  nativeConnectPending: boolean;
  nativeConnectSucceeded: boolean;
  notificationPending: boolean;
  closing?: Promise<void>;
  absent: boolean;
  released: boolean;
}
const nativeAcquisitions = new Map<string, NativeAcquisition>();

// Caller-owned lifetime and policy, independent of MQTT, UI and owner codecs.
// Acquisition is checked at the native boundary; existing traffic can use the
// original bounded promise while a new revision is still being negotiated.
export interface BleDirectConnectionAdmission {
  // Optional operation-only acquisition bound; the owner retires it after bootstrap.
  bootstrapRemaining?(): number;
  readonly signal: AbortSignal;
  assertAcquire(): void;
  assertActive(): void;
  // Notification at actual native acquisition, not scan start.
  onAcquire?(): void;
  // Retire logical work immediately; this is NOT a native-release receipt.
  onClosed?(): void;
}

export async function discoverBlinkerDevice(
  mode: BleApplicationMode,
  timeoutMs = 15_000,
  excludedDeviceIds: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
  matcher?: BleDirectTargetMatcher,
): Promise<BleDirectTarget> {
  const deadline = performance.now() + timeoutMs;
  await initializeBle();
  if (performance.now() >= deadline) throw Error('BLE_DIRECT_SCAN_TIMEOUT');
  return scanFor(mode, Math.max(1, Math.ceil(deadline - performance.now())), undefined, excludedDeviceIds, signal, matcher);
}

export async function discoverBlinkerDevices(
  mode: BleApplicationMode,
  timeoutMs = 2_500,
  signal?: AbortSignal,
  observed?: (target: BleDirectTarget) => void,
): Promise<BleDirectTarget[]> {
  const deadline = performance.now() + timeoutMs;
  await initializeBle();
  if (performance.now() >= deadline) throw Error('BLE_SCAN_DEADLINE');
  return scanForAll(mode, Math.max(1, Math.ceil(deadline - performance.now())), signal, observed);
}

// A rejected native close is unknown physical capacity, across all record
// link instances in this process. Do not clear it on account/page replacement.
let nativeReleaseFailure: Error | undefined;

export class CapacitorBleDirectRecordLink implements BleDirectRecordLink {
  private target?: BleDirectTarget;
  private packetSize = GATT_PACKET_SIZE;
  private receivePacketSize = GATT_PACKET_SIZE;
  private availablePacketSize = GATT_PACKET_SIZE;
  private baselineOnly = false;
  private sending = false;
  private writeWithoutResponse = false;
  private frameId = 0;
  private connected = false;
  private disconnected = false;
  private generation = 0;
  private detachAbort?: () => void;
  private disconnecting?: Promise<void>;
  private acquisition?: NativeAcquisition;
  private bootstrapPriority?: BleBootstrapPriorityWindow;
  private reassembler = new FragmentReassembler();
  private readonly records: Uint8Array[] = [];
  private readonly waiters: Array<{
    resolve(value: Uint8Array): void;
    reject(error: Error): void;
    timer?: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(
    private readonly admission?: BleDirectConnectionAdmission,
    private readonly bootstrapPriorityEnabled = false,
    private readonly att20Pacing?: 'esp32-nimble-ack',
  ) {}

  captureGeneration(): () => void {
    const generation = this.generation;
    const check = () => {
      if (nativeReleaseFailure || !this.connected || this.disconnected || generation !== this.generation)
        throw Error('BLE_DIRECT_TRANSPORT_CHANGED');
      this.admission?.signal.throwIfAborted(); this.admission?.assertActive();
    };
    check(); return check;
  }

  captureRetirementOwner(): BleDirectRetirementOwner {
    const acquisition = this.acquisition;
    if (!acquisition) throw Error('BLE_DIRECT_RETIREMENT_OWNER');
    const assertOwned = () => {
      if (this.acquisition !== acquisition || nativeAcquisitions.get(acquisition.key) !== acquisition)
        throw Error('BLE_DIRECT_RETIREMENT_OWNER');
    };
    assertOwned();
    return Object.freeze({ assertOwned, close: () => {
      // A settled receipt remains readable, never dispatches against a successor.
      if (acquisition.closing) return acquisition.closing;
      if (acquisition.released) return Promise.resolve();
      assertOwned();
      return this.disconnectAcquisition(acquisition);
    }});
  }

  async connect(target: BleDirectTarget): Promise<void> {
    if (this.connected) throw new Error('BLE_DIRECT_ALREADY_CONNECTED');
    validateTarget(target);
    // Do not mutate the generation of an acquisition that is still opening.
    // A closing successor may wait, but cannot overwrite an unresolved owner.
    const previous = this.acquisition;
    if (previous && !previous.released) {
      if (!previous.closing) throw Error('BLE_DIRECT_ACQUISITION_BUSY');
      await previous.closing;
      if (this.acquisition && !this.acquisition.released) throw Error('BLE_DIRECT_ACQUISITION_BUSY');
    }
    const generation = ++this.generation;
    const check = () => {
      if (nativeReleaseFailure) throw nativeReleaseFailure;
      this.admission?.signal.throwIfAborted();
      this.admission?.assertActive();
      if (generation !== this.generation) throw new Error('BLE_DIRECT_CONNECT_CANCELLED');
    };
    check();
    await this.disconnecting;
    await initializeBle();
    check();
    this.admission?.assertAcquire(); // After all async preparation, immediately before native acquisition.
    check();
    if (this.acquisition && !this.acquisition.released) throw Error('BLE_DIRECT_ACQUISITION_BUSY');
    const physicalKey = target.device.deviceId.toLowerCase();
    if (nativeAcquisitions.has(physicalKey)) throw Error('BLE_DIRECT_ACQUISITION_BUSY');
    let finishConnect!: () => void;
    const acquisition: NativeAcquisition = { deviceId: target.device.deviceId, key:physicalKey, connecting: true,
      connectSettled: new Promise<void>(resolve => { finishConnect = resolve; }), nativeConnectStarted:false,nativeConnectPending:false,
      nativeConnectSucceeded:false,notificationPending:false, absent: false, released: false };
    nativeAcquisitions.set(acquisition.key, acquisition);
    this.acquisition = acquisition;
    this.disconnecting = undefined;
    this.disconnected = false;
    this.packetSize = GATT_PACKET_SIZE;
    this.receivePacketSize = GATT_PACKET_SIZE;
    this.availablePacketSize = GATT_PACKET_SIZE;
    this.sending = false;
    const fallbackUntil = baselinePacketHints.get(target.device.deviceId);
    this.baselineOnly = fallbackUntil !== undefined && fallbackUntil > performance.now();
    baselinePacketHints.delete(target.device.deviceId);
    this.target = {
      device: { ...target.device },
      profile: { ...target.profile, modeLocator: target.profile.modeLocator.slice() },
    };
    const abort = () => { void this.disconnect().catch(() => undefined); };
    this.admission?.signal.addEventListener('abort', abort, { once: true });
    this.detachAbort = () => this.admission?.signal.removeEventListener('abort', abort);
    try {
      this.admission?.onAcquire?.();
      check(); acquisition.nativeConnectStarted = true; acquisition.nativeConnectPending = true;
      try { await BleClient.connect(
        target.device.deviceId,
        () => {
          if (nativeAcquisitions.get(acquisition.key) !== acquisition) return;
          acquisition.absent = true;
          if (generation === this.generation) this.onDisconnected();
          // While connect is in flight a later success can reacquire natively.
          if (!acquisition.connecting && !acquisition.closing) this.releaseAcquisition(acquisition);
        },
        { timeout: Math.max(1,Math.min(15_000,Math.ceil(this.admission?.bootstrapRemaining?.()??15_000))) },
      );
      acquisition.nativeConnectSucceeded = true;
      } finally { acquisition.nativeConnectPending = false; }
      check();
      let contract = findGattContract(await BleClient.getServices(target.device.deviceId));
      check();
      if (!contract) {
        await BleClient.discoverServices(target.device.deviceId);
        check();
        contract = findGattContract(await BleClient.getServices(target.device.deviceId));
        check();
      }
      if (!contract) throw new Error('BLE_DIRECT_GATT_CONTRACT_INVALID');
      this.writeWithoutResponse = !contract.receive.properties.write
        && contract.receive.properties.writeWithoutResponse;
      acquisition.notificationPending = true;
      try { await BleClient.startNotifications(
        target.device.deviceId,
        BLINKER_BLE_SERVICE_UUID,
        BLINKER_BLE_TRANSMIT_UUID,
        value => {
          if (nativeAcquisitions.get(acquisition.key) === acquisition && generation === this.generation) this.onFragment(new Uint8Array(
            value.buffer, value.byteOffset, value.byteLength,
          ).slice());
        },
      ); } finally { acquisition.notificationPending = false; }
      check();
      this.connected = true;
      if (this.bootstrapPriorityEnabled && Capacitor.getPlatform() === 'android') {
        this.bootstrapPriority = startBleBootstrapPriority(
          // BleClient puts priority requests in the same JS queue as GATT I/O.
          // Use the exported native plugin for this independent, nonblocking
          // Android hint; never disable or replace the normal GATT queue.
          priority => BluetoothLe.requestConnectionPriority({
            deviceId: target.device.deviceId, connectionPriority: priority,
          }),
          () => generation === this.generation && this.connected
            && !this.disconnected && !this.admission?.signal.aborted,
        );
      }
      acquisition.connecting = false; finishConnect();
    } catch (error) {
      // The owned close itself waits for the original native connect to settle.
      if (acquisition.connecting) { acquisition.connecting = false; finishConnect(); }
      if (!acquisition.released) await this.disconnectAcquisition(acquisition).catch(() => undefined);
      throw error;
    }
  }

  async waitForMode(
    mode: BleApplicationMode,
    timeoutMs = 15_000,
    matcher?: BleDirectTargetMatcher,
  ): Promise<BleDirectTarget> {
    const deviceId = this.target?.device.deviceId;
    if (!deviceId || this.connected) throw new Error('BLE_DIRECT_DISCONNECT_REQUIRED');
    // The provisioning peripheral may rotate its transport address when it
    // restarts in Direct mode. Only follow a matched v3 presence advertisement.
    // The caller must still authenticate the connection before committing.
    if (this.target?.profile.mode === BleApplicationMode.Provisioning
        && mode === BleApplicationMode.Direct && matcher) {
      return scanFor(mode, timeoutMs, undefined, new Set(), this.admission?.signal,
        candidate => candidate.profile.wireVersion === 3 && matcher(candidate));
    }
    return scanFor(mode, timeoutMs, deviceId, new Set(), this.admission?.signal, matcher);
  }

  async sendRecord(record: Uint8Array, writeTimeoutMs?: number, assertAdminTaskCurrent?: () => void): Promise<void> {
    this.admission?.signal.throwIfAborted();
    this.admission?.assertActive();
    if (!this.connected || !this.target || this.disconnected) {
      throw new Error('BLE_DIRECT_NOT_CONNECTED');
    }
    if (!record.length || record.length > MAX_RECORD_SIZE) {
      throw new Error('BLE_DIRECT_RECORD_SIZE');
    }
    if (writeTimeoutMs !== undefined
      && (!Number.isInteger(writeTimeoutMs) || writeTimeoutMs < 1)) {
      throw new Error('BLE_DIRECT_WRITE_TIMEOUT_INVALID');
    }
    if (this.sending) throw new Error('BLE_DIRECT_TX_BUSY');
    this.sending = true;
    const generation = this.generation;
    const packetSize = this.packetSize;
    const checkFragment = () => {
      this.admission?.signal.throwIfAborted();
      this.admission?.assertActive();
      assertAdminTaskCurrent?.();
      if (generation !== this.generation || !this.connected || this.disconnected)
        throw new Error('BLE_DIRECT_NOT_CONNECTED');
    };
    // Web BLE still checks when the plugin dequeues the options. Native
    // task writes also guard the later Capacitor dispatch itself.
    const options = assertAdminTaskCurrent
      ? { get timeout() { checkFragment(); return writeTimeoutMs; } }
      : writeTimeoutMs === undefined ? undefined : { timeout: writeTimeoutMs };
    // The ESP typed task peer acknowledges a fragment only after enqueue.
    // Esp32NimBleLink rejects a full queue. Keep one write in flight, cap
    // starts within a record to two per 10 ms (half the default four-packet
    // RX queue). Include time spent waiting for ACKs in the sliding window.
    // Other traffic and WRITE_NO_RSP retain their original pacing.
    const acknowledgedTask = this.att20Pacing === 'esp32-nimble-ack' && !!assertAdminTaskCurrent
      && !this.writeWithoutResponse && packetSize === GATT_PACKET_SIZE
      && this.target.profile.mode === BleApplicationMode.Direct && this.target.profile.wireVersion === 3;
    let previousTaskStart: number | undefined;
    try {
      this.frameId = this.frameId === 0xff ? 1 : this.frameId + 1;
      const fragments = fragmentBleRecord(record, packetSize, this.frameId);
      for (let index = 0; index < fragments.length; index += 1) {
        checkFragment();
        const fragment = fragments[index]!;
        const method = this.writeWithoutResponse ? 'writeWithoutResponse' : 'write';
        const started = acknowledgedTask ? performance.now() : 0;
        try {
          const view = new DataView(fragment.buffer);
          const deviceId = this.target.device.deviceId;
          if (assertAdminTaskCurrent && Capacitor.isNativePlatform()) {
            await writeGuardedNativeFragment(deviceId, method, view, writeTimeoutMs, checkFragment);
          } else {
            await BleClient[method](deviceId, BLINKER_BLE_SERVICE_UUID, BLINKER_BLE_RECEIVE_UUID, view, options);
          }
        } catch (error) {
          if (generation !== this.generation) throw error;
          if (packetSize > GATT_PACKET_SIZE) rememberBaselinePacket(this.target.device.deviceId);
          // Delivery may have occurred. Never resend a business record at a new
          // size; retire the link and let a new authenticated session use ATT20.
          await this.disconnect().catch(() => undefined);
          throw error;
        }
        this.admission?.signal.throwIfAborted();
        if (generation !== this.generation || !this.connected || this.disconnected)
          throw new Error('BLE_DIRECT_NOT_CONNECTED');
        if (index + 1 < fragments.length) {
          let delay = packetSize > GATT_PACKET_SIZE ? GATT_LARGE_PACKET_DELAY_MS : GATT_INTER_FRAGMENT_DELAY_MS;
          if (acknowledgedTask) {
            delay = previousTaskStart === undefined ? 0
              : Math.ceil(previousTaskStart + GATT_ACK_TASK_WINDOW_MS - performance.now());
            previousTaskStart = started;
          }
          if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    } finally { if (generation === this.generation) this.sending = false; }
  }

  async maxPacketSize(): Promise<number> {
    this.admission?.signal.throwIfAborted();
    this.admission?.assertActive();
    if (!this.connected || !this.target || this.disconnected) throw Error('BLE_DIRECT_NOT_CONNECTED');
    if (this.baselineOnly) return GATT_PACKET_SIZE;
    const generation = this.generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let mtu: number | undefined;
    try {
      // Reading the current native fact must not strand BleClient's shared
      // GATT queue if the optional call outlives this bounded probe.
      mtu = await Promise.race([
        BluetoothLe.getMtu({ deviceId: this.target.device.deviceId }).then(result => result.value),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), GATT_MTU_PROBE_BUDGET_MS); }),
      ]);
    } catch { /* Unsupported platform/probe failure preserves ATT20. */ }
    finally { clearTimeout(timer); }
    this.admission?.signal.throwIfAborted();
    this.admission?.assertActive();
    if (generation !== this.generation || !this.connected || this.disconnected)
      throw Error('BLE_DIRECT_NOT_CONNECTED');
    this.availablePacketSize = Number.isInteger(mtu) && mtu! >= 23 && mtu! <= 517
      ? Math.min(mtu! - 3, GATT_MAX_PACKET_SIZE) : GATT_PACKET_SIZE;
    return this.availablePacketSize;
  }

  applyPacketSize(size: number): void {
    this.admission?.signal.throwIfAborted();
    this.admission?.assertActive();
    if (!this.connected || this.disconnected) throw Error('BLE_DIRECT_NOT_CONNECTED');
    if (!Number.isInteger(size) || size < GATT_PACKET_SIZE || size > this.availablePacketSize)
      throw Error('BLE_DIRECT_PACKET_SIZE_INVALID');
    if (this.sending || (this.reassembler.active && size > this.receivePacketSize))
      throw Error('BLE_DIRECT_PACKET_BOUNDARY_REQUIRED');
    this.receivePacketSize = Math.max(this.receivePacketSize, size);
    this.packetSize = size;
  }

  preparePacketNegotiation(size: number): void {
    this.admission?.signal.throwIfAborted();
    this.admission?.assertActive();
    if (!this.connected || this.disconnected) throw Error('BLE_DIRECT_NOT_CONNECTED');
    if (!Number.isInteger(size) || size < GATT_PACKET_SIZE || size > this.availablePacketSize)
      throw Error('BLE_DIRECT_PACKET_SIZE_INVALID');
    if (this.sending || this.reassembler.active) throw Error('BLE_DIRECT_PACKET_BOUNDARY_REQUIRED');
    // After Method 2, widen RX admission before requesting the change. A
    // peer can enqueue its next record immediately after the ATT20 Hello,
    // while this caller is still asynchronously decrypting that response.
    // TX remains20 until the authenticated answer is accepted.
    this.receivePacketSize = size;
  }

  rememberPacketFallback(): void {
    if (this.target) rememberBaselinePacket(this.target.device.deviceId);
  }

  receiveRecord(timeoutMs = 10_000): Promise<Uint8Array> {
    this.admission?.signal.throwIfAborted();
    this.admission?.assertActive();
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
      return Promise.reject(new Error('BLE_DIRECT_RECEIVE_TIMEOUT_INVALID'));
    }
    const record = this.records.shift();
    if (record) return Promise.resolve(record);
    if (!this.connected || this.disconnected) {
      return Promise.reject(new Error('BLE_DIRECT_NOT_CONNECTED'));
    }
    return new Promise((resolve, reject) => {
      const waiter: (typeof this.waiters)[number] = {
        resolve,
        reject,
      };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          this.reassembler.reset();
          reject(new Error('BLE_DIRECT_RECEIVE_TIMEOUT'));
        }, timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  async disconnect(): Promise<void> {
    if (this.disconnecting) return this.disconnecting;
    const acquisition = this.acquisition;
    if (acquisition) {
      if (acquisition.closing) return acquisition.closing;
      if (acquisition.released) return;
      return this.disconnectAcquisition(acquisition);
    }
    // No native acquisition was made: retire local waiters only.
    this.onDisconnected();
  }

  private releaseAcquisition(acquisition: NativeAcquisition): void {
    if (nativeAcquisitions.get(acquisition.key) !== acquisition) return;
    acquisition.released = true;
    nativeAcquisitions.delete(acquisition.key);
  }

  private disconnectAcquisition(acquisition: NativeAcquisition): Promise<void> {
    if (acquisition.closing) return acquisition.closing;
    const owned = () => {
      if (this.acquisition !== acquisition || nativeAcquisitions.get(acquisition.key) !== acquisition)
        throw Error('BLE_DIRECT_RETIREMENT_OWNER');
    };
    owned();
    ++this.generation;
    this.cancelBootstrapPriority();
    this.detachAbort?.();
    this.detachAbort = undefined;
    const deviceId = acquisition.deviceId;
    this.connected = false;
    this.disconnected = true;
    this.packetSize = GATT_PACKET_SIZE;
    this.receivePacketSize = GATT_PACKET_SIZE;
    this.availablePacketSize = GATT_PACKET_SIZE;
    this.sending = false;
    this.reassembler.reset();
    this.records.length = 0;
    this.rejectWaiters('BLE_DIRECT_DISCONNECTED');
    acquisition.closing = Promise.resolve().then(async () => {
      const nativeClose = async () => {
        owned();
        if (!acquisition.nativeConnectStarted) return;
        await BleClient.stopNotifications(
          deviceId, BLINKER_BLE_SERVICE_UUID, BLINKER_BLE_TRANSMIT_UUID,
        ).catch(() => undefined);
        owned();
        await BleClient.disconnect(deviceId);
        owned();
      };
      // Cancel now, without waiting behind native connect. The first ACK does
      // not release capacity: native connect/notification setup can finish late.
      await nativeClose();
      const lateConnect = acquisition.nativeConnectPending;
      const lateNotifications = acquisition.notificationPending;
      // This is a setup-only barrier, resolved BEFORE connect.catch awaits us.
      await acquisition.connectSettled;
      if ((lateConnect && acquisition.nativeConnectSucceeded) || lateNotifications) await nativeClose();
      this.releaseAcquisition(acquisition);
    }).catch(() => {
      nativeReleaseFailure ??= new Error('BLE_DIRECT_NATIVE_RELEASE_FAILED');
      throw nativeReleaseFailure;
    });
    this.disconnecting = acquisition.closing;
    void acquisition.closing.catch(() => undefined);
    return this.disconnecting;
  }

  finishBootstrap(): void {
    this.bootstrapPriority?.finish();
    this.bootstrapPriority = undefined;
  }

  private cancelBootstrapPriority(): void {
    this.bootstrapPriority?.cancel();
    this.bootstrapPriority = undefined;
  }

  private onFragment(fragment: Uint8Array): void {
    if (!this.connected || this.disconnected) return;
    try {
      this.admission?.signal.throwIfAborted();
      this.admission?.assertActive();
      const record = this.reassembler.push(fragment, this.receivePacketSize);
      if (!record) return;
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(record);
      } else if (this.records.length < 4) {
        this.records.push(record);
      } else {
        throw new Error('BLE_DIRECT_RECEIVE_QUEUE_FULL');
      }
    } catch (error) {
      this.onDisconnected(error instanceof Error ? error.message : 'BLE_DIRECT_FRAGMENT_INVALID');
      void this.disconnect().catch(() => undefined);
    }
  }

  private onDisconnected(reason = 'BLE_DIRECT_DISCONNECTED'): void {
    ++this.generation;
    this.cancelBootstrapPriority();
    this.connected = false;
    this.disconnected = true;
    this.packetSize = GATT_PACKET_SIZE;
    this.receivePacketSize = GATT_PACKET_SIZE;
    this.availablePacketSize = GATT_PACKET_SIZE;
    this.sending = false;
    this.reassembler.reset();
    this.records.length = 0;
    this.rejectWaiters(reason);
  }

  private rejectWaiters(reason: string): void {
    while (this.waiters.length) {
      const waiter = this.waiters.shift()!;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
  }
}

export function fragmentBleRecord(
  record: Uint8Array,
  packetSize: number,
  frameId: number,
): Uint8Array[] {
  if (!(record instanceof Uint8Array) || !record.length || record.length > MAX_RECORD_SIZE
    || !Number.isInteger(packetSize) || packetSize < GATT_PACKET_SIZE
    || packetSize > GATT_MAX_PACKET_SIZE
    || !Number.isInteger(frameId) || frameId < 1 || frameId > 0xff) {
    throw new Error('BLE_DIRECT_FRAGMENT_INPUT_INVALID');
  }
  const capacity = packetSize - FRAGMENT_HEADER_SIZE;
  const count = Math.ceil(record.length / capacity);
  if (count > 0x100) throw new Error('BLE_DIRECT_FRAGMENT_COUNT');
  const fragments: Uint8Array[] = [];
  for (let index = 0, offset = 0; offset < record.length; index += 1) {
    const size = Math.min(capacity, record.length - offset);
    const flags = (offset === 0 ? 1 : 0) | (offset + size === record.length ? 2 : 0);
    const fragment = new Uint8Array(FRAGMENT_HEADER_SIZE + size);
    fragment.set([
      FRAGMENT_MAGIC,
      (FRAGMENT_VERSION << 4) | flags,
      frameId,
      index,
    ]);
    fragment.set(record.subarray(offset, offset + size), FRAGMENT_HEADER_SIZE);
    fragments.push(fragment);
    offset += size;
  }
  return fragments;
}

function initializeBle(): Promise<void> {
  return BleClient.initialize({ androidNeverForLocation: true });
}

export class FragmentReassembler {
  private frameId = 0;
  private nextIndex = 0;
  private payloadCapacity = 0;
  private chunks: Uint8Array[] = [];
  private size = 0;

  get active(): boolean { return this.frameId !== 0; }

  push(fragment: Uint8Array, packetSize: number): Uint8Array | undefined {
    if (!Number.isInteger(packetSize) || packetSize < GATT_PACKET_SIZE || packetSize > GATT_MAX_PACKET_SIZE
      || fragment.length <= FRAGMENT_HEADER_SIZE
      || fragment.length > packetSize || fragment[0] !== FRAGMENT_MAGIC
      || (fragment[1]! >> 4) !== FRAGMENT_VERSION
      || (fragment[1]! & 0x0c) !== 0 || fragment[2] === 0) {
      return this.fail();
    }
    const flags = fragment[1]! & 0x03;
    const start = (flags & 1) !== 0;
    const end = (flags & 2) !== 0;
    const frameId = fragment[2]!;
    const index = fragment[3]!;
    const payload = fragment.slice(FRAGMENT_HEADER_SIZE);
    if (start) {
      if (index !== 0 || this.frameId === frameId) return this.fail();
      // A different START retires an incomplete frame (e.g. known
      // nonconsumption/MTU fallback); payload stride is frozen for this frame.
      this.reset();
      this.frameId = frameId;
      this.payloadCapacity = payload.length;
    } else if (this.frameId === 0 || frameId !== this.frameId || index !== this.nextIndex) {
      return this.fail();
    }
    if ((!end && payload.length !== this.payloadCapacity)
      || (end && payload.length > this.payloadCapacity)
      || this.size + payload.length > MAX_RECORD_SIZE) {
      return this.fail();
    }
    this.chunks.push(payload);
    this.size += payload.length;
    this.nextIndex += 1;
    if (!end) return undefined;
    const output = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }
    this.reset();
    return output;
  }

  reset(): void {
    this.frameId = 0;
    this.nextIndex = 0;
    this.payloadCapacity = 0;
    this.chunks = [];
    this.size = 0;
  }

  private fail(): never {
    this.reset();
    throw new Error('BLE_DIRECT_FRAGMENT_INVALID');
  }
}

async function scanFor(
  mode: BleApplicationMode,
  timeoutMs: number,
  deviceId?: string,
  excludedDeviceIds: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
  matcher?: BleDirectTargetMatcher,
): Promise<BleDirectTarget> {
  let selected: BleDirectTarget | undefined, matchError: unknown, matching = false, finished = false;
  const pending: BleDirectTarget[] = [], evaluated = new Set<string>();
  const deadline = performance.now() + timeoutMs;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    await bleScanner.run([BLINKER_BLE_SERVICE_UUID], timeoutMs, abort.signal, (result, finish) => {
      if (deviceId && result.device.deviceId !== deviceId || excludedDeviceIds.has(result.device.deviceId)) return;
      const profile = parseBlinkerAdvertisement(result);
      if (profile?.mode !== mode) return;
      const target = { device: result.device, profile, rssi: result.rssi };
      if (!matcher) { selected = target; finish(); return; }
      const key = scanIdentity(target);
      // Bound crypto work/candidates even in a crowded or hostile RF environment.
      if (evaluated.has(key) || evaluated.size >= 64 || pending.length >= 16) return;
      evaluated.add(key); pending.push(target);
      if (matching) return;
      matching = true;
      void (async () => {
        try {
          while (!finished && !abort.signal.aborted && pending.length) {
            const candidate = pending.shift()!;
            if (await matcher(candidate)) {
              if (!finished && !abort.signal.aborted && performance.now() < deadline) { selected = candidate; finish(); }
              return;
            }
          }
        } catch (error) { if (!finished) { matchError = error; abort.abort(); } }
        finally { matching = false; }
      })();
    });
    if (!selected) throw Error('BLE_DIRECT_SCAN_TIMEOUT');
    return selected;
  } catch (error) {
    if (matchError) throw matchError;
    if (error instanceof Error && error.message === 'BLE_SCAN_CANCELLED') throw Error('BLE_DIRECT_SCAN_CANCELLED');
    throw error;
  } finally {
    finished = true; abort.abort(); pending.length = 0;
    signal?.removeEventListener('abort', cancel);
  }
}

async function scanForAll(mode: BleApplicationMode, timeoutMs: number, signal?: AbortSignal,
  observed?: (target: BleDirectTarget) => void): Promise<BleDirectTarget[]> {
  const found = new Map<string, BleDirectTarget>();
  await bleScanner.run([BLINKER_BLE_SERVICE_UUID], timeoutMs, signal, result => {
    const profile = parseBlinkerAdvertisement(result);
    if (profile?.mode !== mode) return;
    const target = { device: result.device, profile, rssi: result.rssi }, key = scanIdentity(target);
    if (found.has(key)) found.set(key, target);
    else if (found.size < 64) {
      found.set(key, target);
      observed?.(target);
    }
  });
  return [...found.values()];
}

function scanIdentity(target: BleDirectTarget): string {
  if (target.profile.modeLocator.some(byte => byte !== 0)) {
    return `${target.profile.mode}:${target.profile.wireVersion}:${
      [...target.profile.modeLocator]
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('')
    }`;
  }
  return `transport:${target.device.deviceId.toLowerCase()}`;
}

function serviceData(result: Pick<ScanResult, 'serviceData'>): DataView | undefined {
  if (!result.serviceData) return undefined;
  const match = Object.entries(result.serviceData).find(
    ([uuid]) => normalizeUuid(uuid) === BLINKER_BLE_SERVICE_UUID,
  );
  return match?.[1];
}

function normalizeUuid(value: string): string {
  return value.toLowerCase();
}

function findGattContract(services: BleService[]): {
  receive: BleCharacteristic;
  transmit: BleCharacteristic;
} | undefined {
  const service = services.find(item => normalizeUuid(item.uuid) === BLINKER_BLE_SERVICE_UUID);
  const receive = service?.characteristics.find(
    item => normalizeUuid(item.uuid) === BLINKER_BLE_RECEIVE_UUID,
  );
  const transmit = service?.characteristics.find(
    item => normalizeUuid(item.uuid) === BLINKER_BLE_TRANSMIT_UUID,
  );
  return receive && (receive.properties.write || receive.properties.writeWithoutResponse)
    && transmit && (transmit.properties.notify || transmit.properties.indicate)
    ? { receive, transmit }
    : undefined;
}

function validateTarget(target: BleDirectTarget): void {
  if (!target?.device?.deviceId || !target.profile
    || (target.profile.mode !== BleApplicationMode.Provisioning
      && target.profile.mode !== BleApplicationMode.Direct)) {
    throw new Error('BLE_DIRECT_TARGET_INVALID');
  }
}
