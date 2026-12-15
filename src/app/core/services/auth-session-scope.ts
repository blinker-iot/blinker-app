import { API } from '../../configs/api.config';
import { getServiceRegion, ServiceRegion } from '../../configs/service-region.config';
import { AuthData } from '../model/data.model';

export interface AuthSessionScope {
  readonly authority: string;
  readonly region: ServiceRegion;
}

interface AuthSessionBinding {
  readonly scope: AuthSessionScope;
  readonly isCurrent: () => boolean;
}

// Request fences are internal metadata, not part of the token or API contract.
const bindings = new WeakMap<AuthData, AuthSessionBinding>();

export function captureAuthSessionScope(): AuthSessionScope {
  return Object.freeze({ authority: API.BASE_URL, region: getServiceRegion() });
}

export function isAuthSessionScopeCurrent(scope: AuthSessionScope): boolean {
  return scope.authority === API.BASE_URL && scope.region === getServiceRegion();
}

export function bindAuthSessionScope(
  auth: AuthData,
  scope: AuthSessionScope,
  isCurrent: () => boolean,
): void {
  bindings.set(auth, { scope, isCurrent });
}

export function getAuthSessionBinding(auth: AuthData): AuthSessionBinding | undefined {
  return bindings.get(auth);
}
