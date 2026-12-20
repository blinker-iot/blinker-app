import { describe, expect, it, vi } from 'vitest';
import PullToRefresh from 'pulltorefreshjs';
import { wiFiProvCloudBoundary } from '../../../core/device-v2/provisioning/wifiprov-cloud-boundary';
import { DeviceblockZone } from './deviceblock-zone';

vi.mock('pulltorefreshjs', () => ({ default: { init: vi.fn(), destroyAll: vi.fn() } }));

const harness = () => {
  const zone = Object.create(DeviceblockZone.prototype) as DeviceblockZone;
  Object.assign(zone, {
    _editing: false, _roomid: 0, viewInitialized: true, destroyed: false,
    refresherEnabled: true, swipeEnabled: true,
    slides: [{ roomId: 0, role: 'current', direction: 0 }],
    scrollElement: { scrollTop: 0 }, refreshZone: { nativeElement: {} },
    deviceZone: { nativeElement: { querySelector: vi.fn() } },
    dataService: { auth: {}, room: { list: ['客厅', '卧室'] } },
    imports: vi.fn(() => ({ refresh: vi.fn(async () => undefined) })),
    userService: { getAllInfo: vi.fn(async () => undefined) },
  });
  return zone;
};

describe('device card editor room gesture boundary', () => {
  it('rejects an external room change while editing and releases that boundary afterward', () => {
    const zone = harness();
    const programmatic = vi.spyOn(zone as any, 'startProgrammaticRoomChange').mockImplementation(() => undefined);
    zone.editing = true; zone.roomid = 1;
    expect(zone.roomid).toBe(0);
    expect(programmatic).not.toHaveBeenCalled();
    zone.editing = false; zone.roomid = 1;
    expect(programmatic).toHaveBeenCalledWith(1);
  });

  it('keeps the final pull-to-refresh check locked despite late gesture enable events', () => {
    const zone = harness();
    zone.initRefresh();
    const options = vi.mocked(PullToRefresh.init).mock.lastCall![0] as any;
    expect(options.shouldPullToRefresh()).toBe(true);
    zone.editing = true; zone.refresherEnabledChanged(true);
    expect(zone.refresherEnabled).toBe(false);
    zone.refresherEnabled = true;
    expect(options.shouldPullToRefresh()).toBe(false);
    zone.editing = false;
    expect(options.shouldPullToRefresh()).toBe(true);
  });

  it('blocks pull-to-refresh and delayed gesture callbacks until Local confirms closure', async () => {
    const zone = harness();
    zone.initRefresh();
    const options = vi.mocked(PullToRefresh.init).mock.lastCall![0] as any;
    expect(options.shouldPullToRefresh()).toBe(true);
    const lease = wiFiProvCloudBoundary.enter();
    try {
      expect(options.shouldPullToRefresh()).toBe(false);
      await options.onRefresh();
      await expect(lease.retire(async () => { throw new Error('closing'); })).rejects.toThrow();
      await zone.refresh();
      expect(zone.userService.getAllInfo).not.toHaveBeenCalled();
    } finally { await lease.retire(async () => undefined); }
    expect(options.shouldPullToRefresh()).toBe(true);
    expect(zone.userService.getAllInfo).not.toHaveBeenCalled();
    await options.onRefresh();
    expect(zone.userService.getAllInfo).toHaveBeenCalledOnce();
  });

  it('does not call the account refresh operation while editing', async () => {
    const zone = harness();
    zone.editing = true; await zone.refresh();
    expect(zone.userService.getAllInfo).not.toHaveBeenCalled();
    zone.editing = false; await zone.refresh();
    expect(zone.userService.getAllInfo).toHaveBeenCalledOnce();
  });

  it('refreshes the import source only on All, respecting the same editor and provisioning guards', async () => {
    const zone = harness();
    const refresh = vi.fn(() => new Promise<void>(() => {}));
    Object.assign(zone, { imports: () => ({ refresh }) });
    await zone.refresh();
    expect(refresh).not.toHaveBeenCalled();
    zone._roomid = -1;
    zone.editing = true; await zone.refresh();
    zone.editing = false;
    const lease = wiFiProvCloudBoundary.enter();
    try { await zone.refresh(); } finally { await lease.retire(async () => undefined); }
    expect(refresh).not.toHaveBeenCalled();
    await zone.refresh();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('returns a promise to the pull gesture and releases it even on a rejected refresh', async () => {
    const zone = harness();
    zone.initRefresh();
    const options = vi.mocked(PullToRefresh.init).mock.lastCall![0] as any;
    vi.mocked(zone.userService.getAllInfo).mockRejectedValueOnce(new Error('offline'));
    await expect(options.onRefresh()).resolves.toBeUndefined();
    expect(zone.userService.getAllInfo).toHaveBeenCalledOnce();
  });
});
