import { API } from '../../configs/api.config';
import { bindAuthSessionScope, captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';

describe('auth session scope', () => {
  beforeEach(() => localStorage.clear());

  it('captures an immutable authority and region rather than rereading selection', () => {
    const scope = captureAuthSessionScope();
    expect(Object.isFrozen(scope)).toBe(true);
    expect(scope).toEqual({ authority: API.BASE_URL, region: 'China' });
    expect(isAuthSessionScopeCurrent(scope)).toBe(true);
    localStorage.setItem('service-region', 'Global');
    expect(scope.region).toBe('China');
    expect(isAuthSessionScopeCurrent(scope)).toBe(false);
  });

  it('keeps request fences out of the token contract', () => {
    const auth = { accessToken: 'a', refreshToken: 'r', tokenType: 'bearer' };
    let current = true;
    bindAuthSessionScope(auth, captureAuthSessionScope(), () => current);
    expect(getAuthSessionBinding(auth)?.isCurrent()).toBe(true);
    current = false;
    expect(getAuthSessionBinding(auth)?.isCurrent()).toBe(false);
    expect(Object.keys(auth)).toEqual(['accessToken', 'refreshToken', 'tokenType']);
    expect(getAuthSessionBinding({ ...auth })).toBeUndefined();
  });
});
