// Used by the opt-in build tool and the company-phone environment. Keep this
// module independent of Angular so both use exactly the same admission rules.
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('CLOUD_PHONE_TIMER_PROFILE_INVALID');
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
    check(Object.keys(row).sort().join() === 'accountId,authority,authorityOperation,deviceId,'
      + (warm ? 'offlineAnchor,' : '') + 'snapshotBudget');
    check(!warm || row.offlineAnchor === 'warm');
    check(origin.startsWith('https://') && new URL(origin).origin === origin && row.authority === origin);
    check(typeof row.accountId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(row.accountId));
    check(typeof row.deviceId === 'string'
      && /^device_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.deviceId)
      && row.deviceId !== 'device_00000000-0000-0000-0000-000000000000');
    check(row.authorityOperation === 1 || row.authorityOperation === 2);
    const budget = row.snapshotBudget;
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
