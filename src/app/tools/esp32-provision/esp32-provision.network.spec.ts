import '@angular/compiler';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { BehaviorSubject } from 'rxjs';
import { WiFiProv } from 'capacitor-wifiprov';
import { Esp32ProvisionPage } from './esp32-provision.page';

vi.mock('capacitor-wifiprov', () => ({ WiFiProv: { provision: vi.fn(), scanWifiNetworks: vi.fn() } }));

const pages: Esp32ProvisionPage[] = [];
const network = { ssid: 'fixture-network', rssi: -42, security: 1 };
let setItemSpy: MockInstance<Storage['setItem']>;
let removeItemSpy: MockInstance<Storage['removeItem']>;

function setup() {
  const user = { getAllInfo: vi.fn() };
  const page = new Esp32ProvisionPage(
    { run: (work: () => void) => work() } as any,
    { detectChanges: vi.fn() } as any,
    {} as any, {} as any, user as any,
    { auth: { uuid: 'fixture-owner' }, sessionEpoch: 1 } as any,
    {} as any, { snapshot: { queryParamMap: { get: () => null } } } as any,
    {} as any, {} as any, { active: new BehaviorSubject(true) } as any,
  );
  pages.push(page);
  vi.spyOn(page as any, 'releasePlugin').mockResolvedValue(undefined);
  page.selectedDevice = { name: 'fixture-device', connected: true, transport: 'ble', security: 1, capabilities: [] };
  page.phase = 'ready';
  page.ssid = 'previous-fixture-network';
  page.password = 'fixture-password-draft';
  return { page, user };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(WiFiProv.provision).mockResolvedValue({ success: false });
  // test-setup supplies MemoryStorage, not the browser Storage prototype.
  // Observe its actual instance without changing another suite's values.
  setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => undefined);
  removeItemSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const page of pages.splice(0)) page.ngOnDestroy();
  vi.restoreAllMocks();
});

describe('AR-4 network selection and exact WiFi input boundary', () => {
  it('selects only the SSID, preserving the password draft without sending or remembering it', () => {
    const { page, user } = setup();
    page.selectNetwork(network);
    expect(page.ssid).toBe(network.ssid);
    expect(page.password).toBe('fixture-password-draft');
    expect(page.rememberNetwork).toBe(false);
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    expect(user.getAllInfo).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(removeItemSpy).not.toHaveBeenCalled();
  });

  it('cannot select another network or change remembered preferences while provisioning', () => {
    const { page } = setup();
    page.phase = 'provisioning';
    page.selectNetwork(network);
    page.toggleRemember();
    expect(page.ssid).toBe('previous-fixture-network');
    expect(page.password).toBe('fixture-password-draft');
    expect(page.rememberNetwork).toBe(false);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(removeItemSpy).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it.each(['saved', 'restored', 'forgotten', 'failed-opt-out', 'failed-save', 'unsaved-choice', 'same-name-open'])(
    'never sends the %s network password to a different target or replaces stored Wi-Fi', async source => {
      const { page } = setup();
      if (source === 'failed-save') setItemSpy.mockImplementationOnce(() => { throw Error('unavailable'); });
      if (source === 'same-name-open') page.ssid = network.ssid;
      if (source === 'unsaved-choice') page.selectNetwork({ ...network, ssid: 'another-network' });
      else if (source === 'saved' || source === 'failed-save' || source === 'same-name-open') page.toggleRemember();
      else {
        vi.spyOn(localStorage, 'getItem').mockReturnValue(JSON.stringify({
          remember: true, ssid: 'previous-network', password: 'previous-password',
        }));
        (page as any).restoreNetwork();
      }
      if (source === 'failed-opt-out') removeItemSpy.mockImplementationOnce(() => { throw Error('private detail'); });
      if (source === 'forgotten' || source === 'failed-opt-out') page.toggleRemember();
      setItemSpy.mockClear(); removeItemSpy.mockClear();
      page.selectNetwork(source === 'failed-save' || source === 'unsaved-choice' ? network : { ...network, security: 0 });
      expect(page.rememberNetwork).toBe(false);
      expect(page.networkClearPending).toBe(source !== 'forgotten' && source !== 'unsaved-choice');
      if (source === 'failed-opt-out') expect(page.networkStorageNotice).toContain('未能清除');
      vi.spyOn(page as any, 'installBlinkerIdentity').mockImplementation(async () => {
        (page as any).confirmedIdentityContext = {
          logicalDeviceId: 'device_11111111-1111-4111-8111-111111111111', credentialVersion: 1,
          locator: 'AgICAgICAgICAgICAgICAg',
        };
        (page as any).allocation = { deviceInstanceId: new Uint8Array(16).fill(1) };
      });
      await page.provision();
      expect(WiFiProv.provision).toHaveBeenCalledExactlyOnceWith({ ssid: network.ssid, password: undefined });
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(removeItemSpy).not.toHaveBeenCalled();
    });

  it('retains an unsaved password across a rescan of the same secured name but not an open iOS result', () => {
    const { page } = setup();
    page.selectNetwork(network);
    page.editTargetPassword('draft-for-current-router');
    page.selectNetwork({ ...network, security: 'wifiAuthWpa2Psk', rssi: -49 });
    expect(page.password).toBe('draft-for-current-router');
    page.selectNetwork({ ...network, security: 'wifiAuthOpen' });
    expect(page.password).toBe('');
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(removeItemSpy).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it.each(['restart', 'leave'] as const)('keeps a same-name open network blocked through %s and manual fallback', async action => {
    const { page } = setup();
    vi.spyOn(page as any, 'preparePage').mockResolvedValue(undefined);
    const identity = vi.spyOn(page as any, 'installBlinkerIdentity').mockResolvedValue(undefined);
    page.editTargetSsid(network.ssid);
    page.editTargetPassword('fixture-exact');
    page.toggleRemember();
    page.passwordVisible = true;
    const open = { ...network, security: 0 };
    page.networks = [open, network];
    expect(page.canProvision).toBe(false);
    setItemSpy.mockClear();
    if (action === 'leave') {
      page.ionViewWillLeave();
      await page.ionViewWillEnter();
    } else await page.startOver();
    expect(page.phase).toBe('idle');
    expect(page.passwordVisible).toBe(false);
    page.selectedDevice = { name: 'next-device', connected: true, transport: 'ble', security: 1, capabilities: [] };
    page.phase = 'ready';
    if (action === 'leave') vi.mocked(WiFiProv.scanWifiNetworks).mockRejectedValueOnce({ code: 'WIFIPROV_SCAN_FAILED' });
    else vi.mocked(WiFiProv.scanWifiNetworks).mockResolvedValueOnce({ networks: [] });
    await page.scanWifiNetworks();
    expect(page.networks).toEqual([]);
    expect(page.networkScanMessage).toContain('手动输入');
    expect(page.targetChoiceNotice).toContain('重新选择');
    expect(page.canProvision).toBe(false);
    await page.provision();
    expect(identity).not.toHaveBeenCalled();
    page.networks = [open, network];
    page.selectNetwork(network);
    expect(page.canProvision).toBe(true);
    expect(page.password).toBe('fixture-exact');
    expect(page.rememberNetwork).toBe(true);
    page.selectNetwork(open);
    expect(page.password).toBe('');
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(removeItemSpy).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it.each(['unnamed', 'named'] as const)('only carries a password-first draft to the next device if bound (%s)', async mode => {
    const { page } = setup();
    vi.spyOn(page as any, 'preparePage').mockResolvedValue(undefined);
    page.ssid = '';
    page.editTargetPassword('fixture-first');
    page.passwordVisible = true;
    page.toggleRemember();
    expect(page.rememberNetwork).toBe(false);
    if (mode === 'named') {
      page.editTargetSsid('A');
      page.editTargetSsid('A ');
      expect(page.password).toBe('fixture-first');
    }
    await page.startOver();
    expect(page.passwordVisible).toBe(false);
    expect(page.password).toBe(mode === 'named' ? 'fixture-first' : '');
    page.selectedDevice = { name: 'next-device', connected: true, transport: 'ble', security: 1, capabilities: [] };
    page.phase = 'ready';
    page.editTargetSsid(mode === 'named' ? 'A' : 'B');
    expect(page.password).toBe('');
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(removeItemSpy).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it('allows opting out of a legacy remembered record with an empty name', () => {
    const { page } = setup();
    page.ssid = '';
    page.rememberNetwork = true;
    page.toggleRemember();
    expect(page.rememberNetwork).toBe(false);
    expect(removeItemSpy).toHaveBeenCalledExactlyOnceWith('wifiProvNetwork');
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('requires an explicit choice to replace an existing Wi-Fi record with the new pair', () => {
    const { page } = setup();
    page.toggleRemember();
    setItemSpy.mockClear();
    page.selectNetwork(network);
    page.password = 'new-password';
    page.selectNetwork(network);
    expect(page.password).toBe('new-password');
    expect(setItemSpy).not.toHaveBeenCalled();
    page.toggleRemember();
    expect(page.rememberNetwork).toBe(true);
    expect(page.networkClearPending).toBe(false);
    expect(page.networkStorageNotice).toBe('');
    expect(setItemSpy).toHaveBeenCalledExactlyOnceWith('wifiProvNetwork', JSON.stringify({
      ssid: network.ssid, password: 'new-password', remember: true,
    }));
  });

  it('blocks empty or whitespace-only SSID before identity work or native sending', async () => {
    const { page } = setup();
    const identity = vi.spyOn(page as any, 'installBlinkerIdentity').mockResolvedValue(undefined);
    for (const ssid of ['', '   ']) {
      page.ssid = ssid;
      expect(page.canProvision).toBe(false);
      await page.provision();
    }
    expect(identity).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it('keeps invalid SoftAP targets out of identity work, saved Wi-Fi and native dispatch', async () => {
    const { page } = setup();
    page.selectedDevice = { ...page.selectedDevice!, transport: 'softap' };
    page.rememberNetwork = true;
    const identity = vi.spyOn(page as any, 'installBlinkerIdentity');
    for (const [ssid, password] of [
      ['ssid\0', ''], ['\x01 ', ''], ['fixture', 'invalid\0'], ['名'.repeat(11), ''], ['fixture', '文'.repeat(22)],
    ]) {
      page.ssid = ssid; page.password = password;
      expect(page.canProvision).toBe(false);
      await page.provision();
    }
    expect(identity).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    expect(page.wifiReceiptUnknown).toBe(false);
    page.ssid = 'open-network'; page.password = '';
    expect(page.canProvision).toBe(true);
  });

  it('passes a selected SSID with significant edge spaces and the exact password to the original native port', async () => {
    const { page, user } = setup();
    const ssid = '  fixture SSID  ', password = '  fixture password  ';
    page.selectNetwork({ ...network, ssid }); page.password = password;
    // Identity is explicitly treated as already confirmed. This is an input
    // boundary test, not Bootstrap, authentication, GATT, or device acceptance.
    const identity = vi.spyOn(page as any, 'installBlinkerIdentity').mockImplementation(async () => {
      (page as any).confirmedIdentityContext = {
        logicalDeviceId: 'device_11111111-1111-4111-8111-111111111111', credentialVersion: 1,
        locator: 'AgICAgICAgICAgICAgICAg',
      };
      (page as any).allocation = { deviceInstanceId: new Uint8Array(16).fill(1) };
    });
    const open = vi.spyOn(page, 'openProvisionedDevice');
    expect(page.canProvision).toBe(true);
    await page.provision();
    expect(identity).toHaveBeenCalledOnce();
    expect(WiFiProv.provision).toHaveBeenCalledExactlyOnceWith({ ssid, password });
    expect(open).not.toHaveBeenCalled(); expect(user.getAllInfo).not.toHaveBeenCalled();
    expect(page.phase).toBe('error'); // Explicit device failure; never infer Cloud success.
  });

  it.each(['same', 'changed', 'opt-out'] as const)(
    'preserves an SDK-approved UTF-8 target at the native boundary only for the same opted-in draft (%s)', async scenario => {
      const { page } = setup();
      const input = '密'.repeat(21) + ' ';
      page.editTargetPassword(input);
      page.rememberNetwork = true;
      const original = page.ssid;
      // Exercise the generic SDK handoff independently of Blinker GetInfo.
      vi.spyOn(page as any, 'installBlinkerIdentity').mockImplementation(async () => {
        Object.assign(page, {
          confirmedIdentityContext: { logicalDeviceId: 'device_11111111-1111-4111-8111-111111111111',
            credentialVersion: 1, locator: 'AgICAgICAgICAgICAgICAg' },
          allocation: { deviceInstanceId: new Uint8Array(16).fill(1) },
        });
        if (scenario === 'changed') page.ssid = 'replacement';
        if (scenario === 'opt-out') page.rememberNetwork = false;
      });
      expect(page.canProvision).toBe(true);
      await page.provision();
      const calls = vi.mocked(WiFiProv.provision).mock.calls;
      expect(calls.length).toBe(1);
      expect(calls[0][0].ssid === original && calls[0][0].password === input).toBe(true);
      const writes = setItemSpy.mock.calls.filter(([key]) => key === 'wifiProvNetwork');
      expect(writes.length).toBe(scenario === 'same' ? 1 : 0);
      if (scenario === 'same') {
        const saved = JSON.parse(writes[0][1]);
        expect(saved.ssid === original && saved.password === input && saved.remember === true).toBe(true);
      }
    });

  it('does not send WiFi when identity work returns without confirmed completion context', async () => {
    const { page } = setup();
    vi.spyOn(page as any, 'installBlinkerIdentity').mockResolvedValue(undefined);
    await page.provision();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    expect(page.phase).toBe('error');
    expect(page.result).toBeUndefined();
  });

  it('remembers WiFi only after an explicit click when the operation is no longer busy', () => {
    const { page } = setup(); page.ssid = network.ssid;
    page.scanningNetworks = true; page.toggleRemember();
    expect(page.rememberNetwork).toBe(false); expect(setItemSpy).not.toHaveBeenCalled();
    page.scanningNetworks = false;
    expect(setItemSpy).not.toHaveBeenCalled();
    page.toggleRemember();
    expect(page.rememberNetwork).toBe(true);
    expect(setItemSpy).toHaveBeenCalledExactlyOnceWith('wifiProvNetwork', JSON.stringify({
      ssid: network.ssid, password: 'fixture-password-draft', remember: true,
    }));
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });
});

describe('Wi-Fi preferences are optional even when WebView storage is unavailable', () => {
  it('keeps initialization usable when reading and clearing storage both throw', async () => {
    const { page } = setup();
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new DOMException('private', 'SecurityError'); });
    removeItemSpy.mockImplementation(() => { throw new DOMException('private', 'SecurityError'); });
    const prepare = vi.spyOn(page as any, 'preparePage').mockResolvedValue(undefined);
    (page as any).dataService.authDataChanged = new BehaviorSubject(null);
    await page.ngOnInit();
    expect(prepare).toHaveBeenCalledOnce();
    expect(page.canProvision).toBe(true);
    expect(page.networkStorageNotice).toContain('手动输入');
    expect(removeItemSpy).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it.each(['{', 'null', '{"remember":1,"ssid":"fixture","password":"private"}',
    '{"remember":true,"ssid":{},"password":"private"}',
    '{"remember":true,"ssid":"fixture","password":[1]}'])('ignores invalid saved input %# without breaking the form', raw => {
    const { page } = setup();
    vi.spyOn(localStorage, 'getItem').mockReturnValue(raw);
    (page as any).restoreNetwork();
    expect(page.canProvision).toBe(true);
    expect(page.rememberNetwork).toBe(false);
    expect(page.ssid).toBe('previous-fixture-network');
    expect(page.password).toBe('fixture-password-draft');
    expect(page.networkStorageNotice).toContain('手动输入');
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it('keeps the password draft and makes no network call when a save fails', () => {
    const { page } = setup();
    setItemSpy.mockImplementation(() => { throw new DOMException('sensitive detail', 'QuotaExceededError'); });
    page.toggleRemember();
    expect(page.rememberNetwork).toBe(false);
    expect(page.password).toBe('fixture-password-draft');
    expect(page.networkStorageNotice).toContain('未能保存');
    expect(page.operationBusy).toBe(false);
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it('never writes the password again after a failed opt-out, and permits a separate clear retry', () => {
    const { page } = setup();
    page.rememberNetwork = true;
    removeItemSpy.mockImplementationOnce(() => { throw new DOMException('private', 'SecurityError'); });
    page.toggleRemember();
    expect(page.rememberNetwork).toBe(false);
    expect(page.networkStorageNotice).toContain('未能清除');
    expect(page.networkClearPending).toBe(true);
    page.retryForgetNetwork();
    expect(removeItemSpy).toHaveBeenCalledTimes(2);
    expect(page.networkStorageNotice).toBe('');
    expect(page.networkClearPending).toBe(false);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it.each([true, false])('an explicit send still finishes once when storage throws (remember=%s)', async remember => {
    const { page } = setup();
    page.rememberNetwork = remember;
    const fail = () => { throw new DOMException('private', 'QuotaExceededError'); };
    setItemSpy.mockImplementation(fail); removeItemSpy.mockImplementation(fail);
    const identity = vi.spyOn(page as any, 'installBlinkerIdentity').mockImplementation(async () => {
      (page as any).confirmedIdentityContext = {
        logicalDeviceId: 'device_11111111-1111-4111-8111-111111111111', credentialVersion: 1,
        locator: 'AgICAgICAgICAgICAgICAg',
      };
      (page as any).allocation = { deviceInstanceId: new Uint8Array(16).fill(1) };
    });
    await Promise.all([page.provision(), page.provision()]);
    expect(identity).toHaveBeenCalledOnce();
    expect(WiFiProv.provision).toHaveBeenCalledExactlyOnceWith({
      ssid: 'previous-fixture-network', password: 'fixture-password-draft',
    });
    expect(page.isProvisioning).toBe(false);
    expect(page.operationBusy).toBe(false);
    expect(page.rememberNetwork).toBe(false);
    if (remember) expect(page.networkStorageNotice).toContain('未能保存');
  });
});
