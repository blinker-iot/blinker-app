// Used by the opt-in build tool and the company-phone environment. Keep this
// module independent of Angular so both use exactly the same admission rules.
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('CLOUD_PHONE_TIMER_PROFILE_INVALID');
}

// A forward-paired BLE card can use the original card's active task scope.
// It cannot bootstrap or rebind it. 'existing' is local to the App and is
// never serialized as a protocol operation. Only the four canonical final
// characters are valid when encoding a 16-byte peer ID without padding.
export function cloudTimerTarget(id: unknown, operation: unknown): boolean {
  if (typeof id !== 'string') return false;
  if (operation === 'existing') {
    return /^ble_[A-Za-z0-9_-]{21}[AQgw]$/.test(id) && id !== 'ble_AAAAAAAAAAAAAAAAAAAAAA';
  }
  return (operation === 1 || operation === 2)
    && /^device_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
    && id !== 'device_00000000-0000-0000-0000-000000000000';
}

export function cloudPhoneTimerProfile(text: unknown, origin: string,
  snapshots?: readonly { authority: string; deviceId: string }[]) {
  check(typeof text === 'string' && text.length > 0 && text.length <= 2048);
  try {
    const profile = JSON.parse(text);
    check(JSON.stringify(profile) === text && Object.keys(profile).sort().join() === 'bindings,contract,sealed');
    check(profile.contract === 'admin-ble-tasks/3' && profile.sealed === true
      && Array.isArray(profile.bindings) && profile.bindings.length === 1);
    const row = profile.bindings[0], warm = Object.prototype.hasOwnProperty.call(row, 'offlineAnchor');
    const paced = Object.prototype.hasOwnProperty.call(row, 'att20Pacing');
    check(Object.keys(row).sort().join() === 'accountId,' + (paced ? 'att20Pacing,' : '') + 'authority,authorityOperation,deviceId,'
      + (warm ? 'offlineAnchor,' : '') + 'snapshotBudget');
    check(!warm || row.offlineAnchor === 'warm');
    check(origin.startsWith('https://') && new URL(origin).origin === origin && row.authority === origin);
    check(typeof row.accountId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(row.accountId));
    check(cloudTimerTarget(row.deviceId, row.authorityOperation));
    const budget = row.snapshotBudget;
    // A local first-install profile must never opt a secondary card in by
    // accident. This marker is for a reviewed, already paired NimBLE peer.
    check(!paced || (row.authorityOperation === 'existing'
      && row.att20Pacing === 'esp32-nimble-paired-ack' && budget.maxRecords === 4));
    check(Object.keys(budget).sort().join() === 'maxRecords,maxTargets'
      && Number.isSafeInteger(budget.maxRecords) && budget.maxRecords >= 1 && budget.maxRecords <= 10
      && Number.isSafeInteger(budget.maxTargets) && budget.maxTargets >= 1
      && budget.maxTargets + budget.maxRecords + 3 + Number(warm) <= 32);
    // One task carrier per card. An invalid optional snapshot must not
    // disappear silently when both selectors were supplied.
    check(snapshots === undefined || (snapshots.length > 0
      && snapshots.every(s => s.authority === origin && s.deviceId !== row.deviceId)));
    Object.freeze(budget);
    Object.freeze(row);
    Object.freeze(profile.bindings);
    return Object.freeze(profile);
  } catch {
    throw Error('CLOUD_PHONE_TIMER_PROFILE_INVALID');
  }
}
