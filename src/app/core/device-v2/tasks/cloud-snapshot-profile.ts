// Explicit QA builds only. Keep this parser dependency-free: the profile
// build tool and the browser must validate exactly the same admission input.
declare const BLINKER_CLOUD_TASK_SNAPSHOT: string | undefined;
export interface SnapshotBinding {
  readonly authority: string;
  readonly accountId: string;
  readonly deviceId: string;
  readonly capacity: number;
}

export function readCloudSnapshotProfile(text: unknown): readonly SnapshotBinding[] {
  if (typeof text !== 'string' || !text || text.length > 4096) return [];
  try {
    const profile = JSON.parse(text);
    if (JSON.stringify(profile) !== text || profile.contract !== 'device-task-snapshot/1'
        || Object.keys(profile).sort().join() !== 'bindings,contract'
        || !Array.isArray(profile.bindings) || profile.bindings.length < 1 || profile.bindings.length > 8) return [];
    const keys = new Set<string>();
    const validId = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
    for (const row of profile.bindings) {
      if (Object.keys(row).sort().join() !== 'accountId,authority,capacity,deviceId'
          || typeof row.authority !== 'string' || !/^https?:\/\//.test(row.authority)
          || new URL(row.authority).origin !== row.authority || row.authority.length > 512
          || !validId(row.accountId) || !validId(row.deviceId) || row.deviceId.startsWith('ble_')
          || !Number.isSafeInteger(row.capacity) || row.capacity < 1 || row.capacity > 10) return [];
      const key = JSON.stringify([row.authority, row.accountId, row.deviceId]);
      if (keys.has(key)) return [];
      keys.add(key);
      Object.freeze(row);
    }
    return Object.freeze(profile.bindings);
  } catch { return []; }
}

export function cloudSnapshotSelector(
  account: () => { authority: string; accountId: string },
  input: unknown = typeof BLINKER_CLOUD_TASK_SNAPSHOT === 'undefined' ? undefined : BLINKER_CLOUD_TASK_SNAPSHOT,
): (id: string) => number | undefined {
  const rows = readCloudSnapshotProfile(input);
  return id => {
    if (!rows.length || typeof globalThis.crypto?.subtle?.digest !== 'function') return undefined;
    const active = account();
    return rows.find(row => row.authority === active.authority && row.accountId === active.accountId
      && row.deviceId === id)?.capacity;
  };
}
