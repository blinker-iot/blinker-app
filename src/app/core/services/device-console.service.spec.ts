import { NEVER, finalize, of } from 'rxjs';
import { DeviceConsole, DeviceConsoleService, installConsole, installedConsoleRevision } from './device-console.service';
import type { BlinkerDevice } from '../model/device.model';

const id = 'device_stored_schema1_console';
const baseUrl = 'https://gateway.example';

function storedConsole(): DeviceConsole {
  return {
    logicalDeviceId: id, name: 'R4 WiFi', deviceType: 'WiFi', revision: 0,
    layout: { schemaVersion: 1, revision: 1, manifestFingerprint: 'ab'.repeat(32), columns: 8,
      widgets: [
        { widgetId: 'endpoint-1', type: 'switch', endpointKey: 'power', grid: { x: 0, y: 0, width: 8, height: 1 } },
        { widgetId: 'endpoint-2', type: 'value', endpointKey: 'buttonPresses', grid: { x: 0, y: 1, width: 8, height: 1 } },
        { widgetId: 'endpoint-3', type: 'button', endpointKey: 'button', grid: { x: 0, y: 2, width: 8, height: 1 } },
        { widgetId: 'endpoint-4', type: 'value', endpointKey: 'uptimeSeconds', grid: { x: 0, y: 3, width: 8, height: 1 } },
      ] },
    uiConfig: {}, defaultMode: 'normal', availableModes: ['normal'],
    capabilities: { canRead: true, canCommand: true, commandEndpointKeys: null,
      canEditConsole: true, canManageSharing: true },
  };
}

describe('DeviceConsoleService stored PageLayout compatibility', () => {
  it('rejects a stale console before mutating the shared config but allows current permissions and independent inventories', () => {
    const device = { deviceName: id, config: { isShared: true }, data: {} } as BlinkerDevice;
    const latest = { ...storedConsole(), revision: 7, name: '已更新', uiConfig: { hiddenEndpointKeys: ['power'] } };
    installConsole(device, latest);
    const refreshed = { ...device, data: {} } as BlinkerDevice;
    installConsole(refreshed, { ...latest, capabilities: { ...latest.capabilities, canEditConsole: false, canCommand: false } });
    expect(() => installConsole(refreshed, storedConsole())).toThrowError(expect.objectContaining({ code: 'DEVICE_CONSOLE_CONFLICT' }));
    expect(device.config).toMatchObject({ hiddenEndpointKeys: ['power'], customName: '已更新', canEditConsole: false });
    expect(refreshed.data.canCommand).toBe(false);
    expect(installedConsoleRevision(refreshed)).toBe(7);
    const independent = { ...device, config: { ...device.config }, data: {} } as BlinkerDevice;
    expect(installedConsoleRevision(independent)).toBeUndefined();
    installConsole(independent, storedConsole());
    expect(installedConsoleRevision(independent)).toBe(0);
    expect(installedConsoleRevision(device)).toBe(7);
  });

  it('reads the existing full-row schema-1 controls unchanged through Console', async () => {
    const stored = storedConsole(), get = vi.fn(() => of({ data: stored }));
    const service = new DeviceConsoleService({ get } as any, baseUrl);
    await expect(service.get(id)).resolves.toEqual(stored);
    expect(get).toHaveBeenCalledWith(`${baseUrl}/api/v2/devices/${id}/console`);
  });

  it('cancels a stuck console read and allows a fresh read', async () => {
    vi.useFakeTimers();
    const cancelled = vi.fn(), stored = storedConsole();
    const get = vi.fn().mockReturnValueOnce(NEVER.pipe(finalize(cancelled))).mockReturnValue(of({ data: stored }));
    const service = new DeviceConsoleService({ get } as any, baseUrl);
    try {
      const failure = expect(service.get(id)).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.advanceTimersByTimeAsync(8000);
      await failure;
      expect(cancelled).toHaveBeenCalledOnce();
      await expect(service.get(id)).resolves.toEqual(stored);
      expect(get).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('does not treat explicit new variants or malformed legacy grids as old layouts', async () => {
    for (const change of [{ variant: 'tile' }, { options: {} }, { grid: { x: 1, y: 0, width: 8, height: 1 } }]) {
      const stored = storedConsole();
      stored.layout!.widgets[0] = { ...stored.layout!.widgets[0], ...change } as any;
      const service = new DeviceConsoleService({ get: () => of({ data: stored }) } as any, baseUrl);
      await expect(service.get(id)).rejects.toThrow(/size is not allowed|exceeds the grid/);
    }
  });
});
