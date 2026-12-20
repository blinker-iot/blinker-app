import { BleClient, dataViewToHexString } from '@capacitor-community/bluetooth-le';
import { Capacitor } from '@capacitor/core';
import { BLINKER_BLE_RECEIVE_UUID, BLINKER_BLE_SERVICE_UUID } from './wire';

type WriteMethod = 'write' | 'writeWithoutResponse';
interface NativeBleBridge {
  PluginHeaders?: { name: string; methods: { name: string; rtype: string }[] }[];
  nativePromise?(plugin: string, method: WriteMethod, payload: object): Promise<void>;
}

// BleClient 8.3 copies options inside its FIFO, then Capacitor 8.5 dispatches
// the method in a later microtask. A timeout getter on those options cannot
// veto a write after that hand-off. Keep the same FIFO through completion,
// but call the same native promise endpoint synchronously after the last check.
// Both internal contracts are covered by transport-native-boundary.spec.ts.
export function writeGuardedNativeFragment(
  deviceId: string, method: WriteMethod, view: DataView, timeout: number | undefined,
  assertCurrent: () => void,
): Promise<void> {
  const client = BleClient as unknown as { queue?: (run: () => Promise<void>) => Promise<void> };
  const cap = Capacitor as unknown as NativeBleBridge;
  if (typeof client.queue !== 'function') throw Error('BLE_DIRECT_QUEUE_UNAVAILABLE');

  let enqueued = false;
  const pending = client.queue(async () => {
    // disableQueue() also installs a function, but invokes it inline.
    if (!enqueued) throw Error('BLE_DIRECT_QUEUE_UNAVAILABLE');
    assertCurrent();
    const payload = {
      deviceId, service: BLINKER_BLE_SERVICE_UUID, characteristic: BLINKER_BLE_RECEIVE_UUID,
      value: dataViewToHexString(view), timeout,
    };
    // Let cancellation already queued by the caller run before committing.
    await Promise.resolve();
    const header = cap.PluginHeaders?.find(item => item.name === 'BluetoothLe');
    if (typeof cap.nativePromise !== 'function'
      || !header?.methods?.some(item => item.name === method && item.rtype === 'promise')) {
      throw Error('BLE_DIRECT_NATIVE_WRITE_UNAVAILABLE');
    }
    assertCurrent();
    return cap.nativePromise('BluetoothLe', method, payload);
  });
  enqueued = true;
  return pending;
}
