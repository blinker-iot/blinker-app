import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BleClient } from '@capacitor-community/bluetooth-le';
import { CapacitorBleDirectRecordLink } from './transport';
import { BleApplicationMode, BLINKER_BLE_SERVICE_UUID, BLINKER_BLE_RECEIVE_UUID, BLINKER_BLE_TRANSMIT_UUID } from './wire';

// Keep the installed BleClient queue. Only the leaf bridge is synthetic.
const bridge = vi.hoisted(() => ({
  initialize: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), getServices: vi.fn(),
  startNotifications: vi.fn(), stopNotifications: vi.fn(), addListener: vi.fn(),
  write: vi.fn(), writeWithoutResponse: vi.fn(), isEnabled: vi.fn(),
}));
vi.mock('@capacitor/core', async importOriginal => {
  const core = await importOriginal<typeof import('@capacitor/core')>();
  return Object.assign({}, core, { registerPlugin: (name: string, options?: any) =>
    name === 'BluetoothLe' ? bridge : core.registerPlugin(name, options) });
});

describe('BLE timer admission at queued native dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridge.addListener.mockResolvedValue({ remove: vi.fn() });
  });

  for (const method of ['write', 'writeWithoutResponse'] as const) {
    it.each(['current', 'expired', 'disconnected'])('checks the actual ' + method + ' queue after a delay (%s)', async state => {
      bridge.getServices.mockResolvedValue({ services: [{ uuid: BLINKER_BLE_SERVICE_UUID, characteristics: [
        { uuid: BLINKER_BLE_RECEIVE_UUID, properties: { [method]: true } },
        { uuid: BLINKER_BLE_TRANSMIT_UUID, properties: { notify: true } },
      ] }] });
      const link = new CapacitorBleDirectRecordLink();
      const target = { device: { deviceId: 'timer-queue' }, profile: { mode: BleApplicationMode.Direct,
        wireVersion: 3, capabilities: 0x51, modeLocator: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) } };
      await link.connect(target);
      let release!: () => void, expired = false;
      const held = new Promise<void>(resolve => { release = resolve; });
      bridge.isEnabled.mockImplementationOnce(async () => { await held; return { value: true }; });
      const ahead = BleClient.isEnabled();
      try {
        await vi.waitFor(() => expect(bridge.isEnabled).toHaveBeenCalledOnce());
        const guard = vi.fn(() => { if (expired) throw Error('TASK_DEADLINE_EXPIRED'); });
        const send = link.sendRecord(Uint8Array.of(1, 2), undefined, guard);
        expect(guard).toHaveBeenCalled();
        expect(bridge[method]).not.toHaveBeenCalled();
        expired = state === 'expired';
        const closing = state === 'disconnected' ? link.disconnect() : undefined;
        release();
        if (state === 'current') {
          await send;
          expect(bridge[method]).toHaveBeenCalledOnce();
        } else {
          await expect(send).rejects.toThrow(expired ? 'TASK_DEADLINE_EXPIRED' : 'BLE_DIRECT_NOT_CONNECTED');
          expect(bridge.write).not.toHaveBeenCalled();
          expect(bridge.writeWithoutResponse).not.toHaveBeenCalled();
        }
        await closing;
      } finally {
        release();
        await ahead;
        await link.disconnect();
      }
    });
  }
});
