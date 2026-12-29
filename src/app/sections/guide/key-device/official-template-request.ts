import { captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from '../../../core/services/auth-session-scope';
import type { DataService } from '../../../core/services/data.service';

export function templateSession(data: DataService): () => boolean {
  const scope = captureAuthSessionScope(), epoch = data.sessionEpoch, owner = data.auth?.uuid;
  let valid = true;
  return () => {
    // Once this interaction observes retirement, returning to the same
    // region or completing another login must not revive a pending write.
    if (!valid) return false;
    try {
      const binding = data.auth && getAuthSessionBinding(data.auth);
      valid = !!owner && data.auth?.uuid === owner && !!data.auth.accessToken
        && data.isAuthCommitted === true && data.sessionEpoch === epoch && isAuthSessionScopeCurrent(scope)
        && (!binding || (binding.isCurrent() && isAuthSessionScopeCurrent(binding.scope)));
    } catch { valid = false; }
    return valid;
  };
}

export interface TemplateKeyRequest {
  readonly name: string;
  readonly zipson: string;
  current(data: DataService): boolean;
}

// Match the migration guide's in-memory handoff. Neither a URL nor restored
// navigation state can request a key or replay a template on another account.
const requests = new WeakMap<object, TemplateKeyRequest>();

export function requestTemplateKey(data: DataService, name: string, zipson: string): object {
  const current = templateSession(data);
  if (!current()) throw new Error('TEMPLATE_SESSION');
  const info = Object.freeze({});
  requests.set(info, { name, zipson, current: active => active === data && current() });
  return info;
}

export function takeTemplateKeyRequest(info: unknown): TemplateKeyRequest | undefined {
  if (!info || typeof info !== 'object') return;
  const request = requests.get(info);
  requests.delete(info);
  return request;
}
