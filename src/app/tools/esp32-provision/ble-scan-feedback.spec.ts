import { BleScanCooldown, BleScanFeedback, bleScanFailureCode } from './ble-scan-feedback';

describe('safe BLE scan feedback', () => {
  it('measures each awaited phase and only the first observation', () => {
    let now = 0;
    const f = new BleScanFeedback(new BleScanCooldown(() => now), () => now);
    f.begin(); now = 17; f.advance('ownership'); now = 40; f.advance('native-start');
    now = 51; f.advance('discovery'); now = 123; f.firstResult(); f.firstResult();
    now = 200; f.advance('native-stop'); now = 235; f.end('stopped');
    expect(f.events.filter(e => e.outcome === 'ok').map(e => e.elapsedMs)).toEqual([17, 23, 11, 149]);
    expect(f.events.filter(e => e.outcome === 'first-result')).toEqual([
      { run: 1, phase: 'discovery', outcome: 'first-result', elapsedMs: 72 },
    ]);
    expect(f.events.at(-1)).toMatchObject({ phase: 'native-stop', outcome: 'stopped', elapsedMs: 35 });
    expect(f.active).toBe(false);
  });
  it('retains throttling across page feedback instances without automatic scanning', () => {
    let now = 0;
    const cooldown = new BleScanCooldown(() => now);
    const f = new BleScanFeedback(cooldown, () => now);
    f.begin(); f.advance('native-start'); f.fail(Error('BLE_SCAN_THROTTLED'));
    expect(f.retrySeconds).toBe(30);
    now = 1200; f.fail(Error('BLE_SCAN_THROTTLED'));
    const next = new BleScanFeedback(cooldown, () => now);
    expect(next.retrySeconds).toBe(29); expect(next.active).toBe(false);
    now = 30_000; expect(next.retrySeconds).toBe(0); expect(next.events).toEqual([]);
  });
  it.each(['BLE_SCAN_BUSY', 'BLE_SCAN_PERMISSION', 'BLE_SCAN_CLOSE_FAILED', 'BLE_SCAN_CANCELLED'])(
    'does not invent a cooldown for %s', code => {
      const f = new BleScanFeedback(new BleScanCooldown()); f.begin(); f.fail({ code });
      expect(f.retrySeconds).toBe(0); expect(f.events.at(-1)?.code).toBe(code);
    });
  it('keeps only bounded projected events, never raw errors, network names or credential text', () => {
    const f = new BleScanFeedback(new BleScanCooldown());
    for (let i = 0; i < 20; i++) {
      f.begin(); f.fail({ message: 'secret SSID or token', stack: 'private', deviceId: 'private' });
    }
    expect(f.events).toHaveLength(32);
    expect(JSON.stringify(f.events)).not.toMatch(/secret|private|SSID|stack|deviceId/);
    expect(f.events.at(-1)?.code).toBe('BLE_SCAN_FAILED');
  });
  it('records an early native result without pretending it arrived after bridge resolution', () => {
    const f = new BleScanFeedback(new BleScanCooldown()); f.begin(); f.advance('native-start');
    f.firstResult(); f.advance('discovery'); f.firstResult();
    expect(f.events.filter(e => e.outcome === 'first-result')).toHaveLength(1);
    expect(f.events.find(e => e.outcome === 'first-result')?.phase).toBe('native-start');
  });
  it('rejects code lookalikes rather than copying arbitrary error messages', () => {
    expect(bleScanFailureCode({ message: 'BLE_SCAN_THROTTLED EXTRA' })).toBe('BLE_SCAN_FAILED');
    expect(bleScanFailureCode({ code: 'OTHER', message: 'BLE_SCAN_THROTTLED' })).toBe('BLE_SCAN_FAILED');
  });
});
