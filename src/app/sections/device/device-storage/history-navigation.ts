import type { Router } from '@angular/router';
import type { DeviceV2AccountContext } from '../../../core/device-v2/account-scope';

export interface StorageFilter { key: string; rangeMs: number }
export interface TrendsFilter extends StorageFilter { to: number }

interface HistoryVisit {
  target: 'storage' | 'trends';
  deviceId: string;
  account: DeviceV2AccountContext;
  storage?: StorageFilter;
  trends?: TrendsFilter;
}

// RouterLink info is transient. Only an opaque object travels with navigation,
// never a field key in the URL, history.state, or persistent storage.
const visits = new WeakMap<object, HistoryVisit>();

export function historyLinkInfo(visit: HistoryVisit): object {
  const info = {};
  visits.set(info, visit);
  return info;
}

export function takeHistoryVisit(router: Router | undefined, target: HistoryVisit['target'],
  deviceId: string, account: DeviceV2AccountContext): HistoryVisit | undefined {
  const nav = router?.currentNavigation() ?? router?.lastSuccessfulNavigation();
  const info = nav?.extras.info;
  if (!info || typeof info !== 'object') return;
  const visit = visits.get(info);
  visits.delete(info);
  if (visit?.target === target && visit.deviceId === deviceId
    && visit.account.authority === account.authority && visit.account.accountId === account.accountId
    && visit.account.sessionEpoch === account.sessionEpoch) return visit;
}
