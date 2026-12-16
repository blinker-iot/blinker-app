import CryptoJS from 'crypto-js';
import { Subject } from 'rxjs';
import type { MaintenanceWindow, ProvisioningBearer, ProvisioningOperation, ProvisioningSwitchResult } from './network-maintenance';

type Access = (window: MaintenanceWindow, prior: ProvisioningOperation | undefined,
  remember: (operation: ProvisioningOperation) => void) => Promise<ProvisioningSwitchResult>;

export function provisioningKey(scope: {authority: string; accountId: string}, id: string): string {
  // Survive re-login but never reuse an operation across users, servers or logical devices.
  return 'ble.provisioning.v1.' + CryptoJS.SHA256(JSON.stringify([scope.authority, scope.accountId, id])).toString();
}

function unpack(value: string): ProvisioningOperation {
  const op = JSON.parse(value);
  const bytes = (a: number[], n: number) => Array.isArray(a) && a.length === n &&
    a.every(x => Number.isInteger(x) && x >= 0 && x <= 255) && a.some(Boolean);
  if (!op || !['ble', 'softap'].includes(op.target) || !bytes(op.id, 16) || !bytes(op.origin, 32))
    throw Error('NETWORK_MAINTENANCE_JOURNAL');
  return { target: op.target, id: new Uint8Array(op.id), origin: new Uint8Array(op.origin) };
}

// Persist only the reconciliation coordinates. A corrupt or unwritable journal
// must never turn an outstanding mutation into a fresh one.
export class ProvisioningJournal {
  private readonly busy = new Set<string>();
  constructor(private readonly changed: () => void, private readonly storage: () => Storage = () => localStorage) {}

  pending(key: string): boolean { return this.storage().getItem(key) !== null; }

  async execute(key: string, target: ProvisioningBearer | undefined, signal: AbortSignal,
    guard: () => void, retire: () => void, exchange: Access): Promise<ProvisioningSwitchResult> {
    if (signal.aborted || this.busy.has(key)) return 'unavailable';
    this.busy.add(key);
    let unresolved = false, closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop = () => {};
    try {
      guard();
      const storage = this.storage();
      let saved = storage.getItem(key);
      unresolved = saved !== null;
      if (target && unresolved) return 'pending';
      if (!target && !unresolved) return 'unavailable';
      const prior = saved === null ? undefined : unpack(saved);
      const wall = Date.now() + 5000, mono = performance.now() + 5000;
      const remaining = () => Math.min(wall - Date.now(), mono - performance.now());
      const check = () => {
        if (closed || signal.aborted || remaining() <= 0) throw Error('NETWORK_MAINTENANCE_EXPIRED');
        guard();
      };
      const remember = (op: ProvisioningOperation) => {
        check();
        if (op.target !== target || unresolved || storage.getItem(key) !== null) throw Error('NETWORK_MAINTENANCE_CONFLICT');
        saved = JSON.stringify({ target, id: Array.from(op.id), origin: Array.from(op.origin) });
        storage.setItem(key, saved);
        unresolved = true;
        if (storage.getItem(key) !== saved) throw Error('NETWORK_MAINTENANCE_JOURNAL');
        this.changed();
      };
      const deadline = new Promise<never>((_, reject) => {
        stop = () => {
          if (closed) return;
          closed = true;
          reject(Error('NETWORK_MAINTENANCE_CANCELLED'));
          retire();
        };
        signal.addEventListener('abort', stop, {once: true});
        timer = setTimeout(stop, 5000);
      });
      check();
      const result = await Promise.race([exchange({check, remaining}, prior, remember), deadline]);
      if (result === 'ready' || result === 'rejected') {
        if (closed || signal.aborted || remaining() <= 0 || !saved || storage.getItem(key) !== saved) return 'unknown';
        storage.removeItem(key);
        this.changed();
      }
      return result;
    } catch {
      return unresolved ? 'unknown' : 'unavailable';
    } finally {
      closed = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      this.busy.delete(key);
    }
  }
}

// The settings view can stay mounted while WiFiProv owns the new bearer.
// Serialize both views against one original operation and refresh the badge.
const changes = new Subject<void>();
export const provisioningChanges = changes.asObservable();
export const provisioningJournal = new ProvisioningJournal(() => changes.next());
