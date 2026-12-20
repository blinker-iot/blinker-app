import { canUseLegacySource, legacySource, type LegacyImportRecord } from '../../core/model/legacy-import.model';
import { captureAuthSessionScope, isAuthSessionScopeCurrent } from '../../core/services/auth-session-scope';
import type { DataService } from '../../core/services/data.service';

// Angular keeps NavigationExtras.info in memory. Only the original object
// can authorize a single transition. Neither the URL nor history.state can
// recreate it, and the router receives no account data or device key.
type Check = (data: DataService, record: LegacyImportRecord) => boolean;
const requests = new WeakMap<object, Check>();

export function requestLegacyKey(data: DataService, record: LegacyImportRecord): object {
  const source = legacySource(record);
  const scope = captureAuthSessionScope();
  const epoch = data.sessionEpoch;
  const user = data.auth?.uuid;
  const info = Object.freeze({});
  requests.set(info, (active, live) =>
    active === data && active.sessionEpoch === epoch && !!active.auth?.accessToken &&
    active.auth.uuid === user && isAuthSessionScopeCurrent(scope) &&
    live.sourceCollection === source.sourceCollection && live.sourceId === source.sourceId &&
    live.logicalDeviceId == null && canUseLegacySource(live, 'key'));
  return info;
}

export function takeLegacyKeyRequest(info: unknown): Check | undefined {
  if (!info || typeof info !== 'object') return undefined;
  const check = requests.get(info);
  requests.delete(info);
  return check;
}
