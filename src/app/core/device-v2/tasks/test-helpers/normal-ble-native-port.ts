import type { ScanResult } from '@capacitor-community/bluetooth-le';
import {
  FragmentReassembler, fragmentBleRecord, parseBlinkerAdvertisement,
  type BleDirectRecordLink,
} from '../../ble-direct/transport';
import {
  BLINKER_BLE_SERVICE_UUID, BLINKER_BLE_RECEIVE_UUID, BLINKER_BLE_TRANSMIT_UUID,
} from '../../ble-direct/wire';

type Peripheral = BleDirectRecordLink & { drainReplies(): Uint8Array[] };
type Notify = (value: DataView) => void;
interface Owner {
  peripheral: Peripheral;
  ready: Promise<void>;
  connecting: boolean;
  connected: boolean;
  closing?: Promise<void>;
  closed: boolean;
  writing: boolean;
  notify?: Notify;
  disconnected?: (id: string) => void;
  reassembler: FragmentReassembler;
  frame: number;
  stride: number;
}

/** Controlled native leaf only. No authentication, grants, task data or session substitution. */
export function createNormalBleNativePort({ advertisement, createPeripheral, mtu = 23 }: {
  advertisement: ScanResult;
  createPeripheral: () => Peripheral;
  mtu?: number;
}) {
  if (!Number.isInteger(mtu) || mtu < 23 || mtu > 517 || !advertisement.device.deviceId) {
    throw Error('NATIVE_PORT_INPUT');
  }
  const physicalId = advertisement.device.deviceId;
  const packetSize = Math.min(244, mtu - 3);
  let owner: Owner | undefined;
  let disposed = false;
  let scanGeneration = 0;
  let scanning = false;
  const listeners = new Set<(value: { value: boolean }) => void>();
  let enabledCallback: ((enabled: boolean) => void) | undefined;
  const stats = {
    connects: 0, disconnects: 0, releases: 0, scans: 0, scanStops: 0,
    writes: 0, records: 0, replyRecords: 0, notifications: 0,
    lateRepliesDropped: 0, occupiedRejections: 0, activeOwner: false, nativeOwnerCount: 0,
    enabledStarts: 0, enabledStops: 0,
  };
  function id(value: string): void {
    if (disposed || value !== physicalId) throw Error('NATIVE_PORT_DEVICE');
  }
  function current(value: string): Owner {
    id(value);
    if (!owner || !owner.connected || owner.closing || owner.closed) throw Error('NATIVE_PORT_NOT_READY');
    return owner;
  }
  function live(o: Owner): boolean { return owner === o && !o.closing && !o.closed && o.connected; }
  function characteristic(service: string, uuid: string, expected: string): void {
    if (service.toLowerCase() !== BLINKER_BLE_SERVICE_UUID || uuid.toLowerCase() !== expected) {
      throw Error('NATIVE_PORT_CHARACTERISTIC');
    }
  }
  async function write(deviceId: string, service: string, uuid: string, value: DataView): Promise<void> {
    const o = current(deviceId);
    characteristic(service, uuid, BLINKER_BLE_RECEIVE_UUID);
    if (o.writing) throw Error('NATIVE_PORT_WRITE_BUSY');
    // ATT writes may be smaller than the negotiated maximum (Hello starts at20).
    const packet = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    const record = o.reassembler.push(packet, packetSize);
    stats.writes++;
    if (!record) return;
    o.writing = true;
    try {
      stats.records++;
      await o.peripheral.sendRecord(record);
      const replies = o.peripheral.drainReplies();
      for (const reply of replies) {
        if (!live(o) || !o.notify) { stats.lateRepliesDropped++; continue; }
        stats.replyRecords++;
        // Mirror the incoming record's actual ATT stride, not just maximum MTU.
        const stride = o.stride;
        for (const fragment of fragmentBleRecord(reply, stride, o.frame)) {
          if (!live(o) || !o.notify) { stats.lateRepliesDropped++; break; }
          stats.notifications++;
          o.notify(new DataView(fragment.buffer, fragment.byteOffset, fragment.byteLength));
        }
        o.frame = o.frame === 255 ? 1 : o.frame + 1;
      }
    } finally { o.writing = false; }
  }
  // Frozen per frame below; a final short fragment must not reduce reply stride.
  const nativeWrite = async (deviceId: string, service: string, uuid: string, value: DataView) => {
    const o = current(deviceId);
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if ((bytes[1]! & 1) !== 0) o.stride = Math.min(packetSize, Math.max(20, bytes.length));
    await write(deviceId, service, uuid, value);
  };
  const BleClient = {
    async initialize(_options?: unknown) { if (disposed) throw Error('NATIVE_PORT_DISPOSED'); },
    async isEnabled() { return !disposed; },
    async startEnabledNotifications(callback: (enabled: boolean) => void) {
      if (disposed || enabledCallback) throw Error('NATIVE_PORT_ENABLED_BUSY');
      enabledCallback = callback; stats.enabledStarts++;
    },
    async stopEnabledNotifications() { enabledCallback = undefined; stats.enabledStops++; },
    async addListener(name: string, callback: (value: { value: boolean }) => void) {
      if (name !== 'onEnabledChanged') throw Error('NATIVE_PORT_EVENT');
      listeners.add(callback); return { remove: async () => { listeners.delete(callback); } };
    },
    async requestLEScan(_options: unknown, callback: (value: ScanResult) => void) {
      if (disposed || scanning) throw Error('NATIVE_PORT_SCAN_BUSY');
      scanning = true; const generation = ++scanGeneration; stats.scans++;
      queueMicrotask(() => { if (scanning && generation === scanGeneration && !disposed) callback(advertisement); });
    },
    async stopLEScan() { scanning = false; scanGeneration++; stats.scanStops++; },
    async connect(deviceId: string, disconnected?: (id: string) => void, _options?: unknown) {
      id(deviceId);
      if (owner) { stats.occupiedRejections++; throw Error('NATIVE_PORT_OCCUPIED'); }
      const profile = parseBlinkerAdvertisement(advertisement);
      if (!profile) throw Error('NATIVE_PORT_ADVERTISEMENT');
      const o: Owner = { peripheral: createPeripheral(), ready: Promise.resolve(), connecting: true,
        connected: false, closed: false, writing: false, disconnected, reassembler: new FragmentReassembler(), frame: 1, stride: 20 };
      owner = o; stats.activeOwner = true; stats.nativeOwnerCount = 1; stats.connects++;
      o.ready = Promise.resolve().then(() => o.peripheral.connect({ device: advertisement.device, profile, rssi: advertisement.rssi }))
        .then(() => { o.connected = true; }).finally(() => { o.connecting = false; });
      await o.ready;
      if (o.closing || o.closed) throw Error('NATIVE_PORT_RETIRED');
    },
    async getServices(deviceId: string) {
      current(deviceId);
      return [{ uuid: BLINKER_BLE_SERVICE_UUID, characteristics: [
        { uuid: BLINKER_BLE_RECEIVE_UUID, properties: { write: true, writeWithoutResponse: true } },
        { uuid: BLINKER_BLE_TRANSMIT_UUID, properties: { notify: true, indicate: false } },
      ] }];
    },
    async discoverServices(deviceId: string) { current(deviceId); },
    async startNotifications(deviceId: string, service: string, uuid: string, callback: Notify) {
      const o = current(deviceId); characteristic(service, uuid, BLINKER_BLE_TRANSMIT_UUID); o.notify = callback;
    },
    async stopNotifications(deviceId: string, service: string, uuid: string) {
      id(deviceId); characteristic(service, uuid, BLINKER_BLE_TRANSMIT_UUID);
      if (owner) owner.notify = undefined;
    },
    write: nativeWrite,
    writeWithoutResponse: nativeWrite,
    async disconnect(deviceId: string) {
      id(deviceId); const o = owner;
      if (!o) return;
      if (!o.closing) {
        stats.disconnects++;
        o.closing = Promise.resolve().then(async () => {
          // A close ACK cannot release a connect that may still acquire later.
          try { await o.ready; } catch { /* still close this exact peripheral */ }
          await o.peripheral.disconnect();
          o.notify = undefined; o.reassembler.reset(); o.closed = true; o.connected = false;
          if (owner === o) { owner = undefined; stats.activeOwner = false; stats.nativeOwnerCount = 0; stats.releases++; }
          o.disconnected?.(physicalId);
        });
      }
      await o.closing;
    },
  };
  const BluetoothLe = {
    async getMtu({ deviceId }: { deviceId: string }) { current(deviceId); return { value: mtu }; },
    async requestConnectionPriority({ deviceId }: { deviceId: string; connectionPriority: number }) { current(deviceId); },
  };
  return { BleClient, BluetoothLe, stats,
    async dispose() {
      scanning = false; scanGeneration++;
      await BleClient.disconnect(physicalId);
      listeners.clear(); enabledCallback = undefined; disposed = true;
    },
  };
}
