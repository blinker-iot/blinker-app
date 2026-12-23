import { NEVER, TimeoutError, finalize } from 'rxjs';
import { DevicePanelService } from './device-panel.service';
import { DeviceService } from './device.service';
import { panelWriteUnconfirmed } from '../device-v2/panel-write';

describe('silent panel requests', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('cancels a missing legacy panel reply without installing or resending', async () => {
    vi.useFakeTimers();
    const closed = vi.fn(), wait = () => NEVER.pipe(finalize(closed));
    const http = { get: vi.fn(wait), put: vi.fn(wait) };
    const service = new DevicePanelService(http as never);
    vi.spyOn(service as any, 'panelId').mockResolvedValue('0'.repeat(64));
    const device = { config: { mode: 'test' }, deviceName: 'offline' } as any;
    const attempts = [service.get(device), service.save(device, {} as never, {}, 4)]
      .map(call => call.catch(error => error));
    await vi.advanceTimersByTimeAsync(7999);
    expect(closed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toHaveBeenCalledTimes(2);
    for (const result of await Promise.all(attempts)) expect(result).toBeInstanceOf(TimeoutError);
    expect(http.get).toHaveBeenCalledOnce();
    expect(http.put).toHaveBeenCalledOnce();
    expect(device.config).toEqual({ mode: 'test' });
  });

  it('settles the direct UI config write as unconfirmed when the patch never responds', async () => {
    vi.useFakeTimers();
    const closed = vi.fn();
    const patch = vi.fn(() => NEVER.pipe(finalize(closed)));
    const device = { config: { mode: 'bbp2' }, deviceName: 'offline' };
    const result = DeviceService.prototype.saveDeviceConfig.call({ http: { patch } } as any, device, {panelMode:'custom'});
    await vi.advanceTimersByTimeAsync(8000);
    expect(closed).toHaveBeenCalledOnce();
    expect(await result).toBe(false);
    expect(patch).toHaveBeenCalledOnce();
  });

  it('distinguishes missing acknowledgements from authorization and revision failures', () => {
    expect(panelWriteUnconfirmed({ httpStatus: 0, code: 'NETWORK_ERROR' })).toBe(true);
    expect(panelWriteUnconfirmed({ status: 503 })).toBe(true);
    expect(panelWriteUnconfirmed({ httpStatus: 403 })).toBe(false);
    expect(panelWriteUnconfirmed({ status: 409 })).toBe(false);
  });
});
