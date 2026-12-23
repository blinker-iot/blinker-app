import { Wechat } from 'capacitor-wechat';
import type { LoginGuard } from './auth.service';

// The page creates a fresh guard per submission. Only a successful native
// read can prepare it, and only that submission can consume the result once.
const ready = new WeakSet<LoginGuard>();

async function probe() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Wechat.isInstalled(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3000); }),
    ]);
    if (result === null) return 'timeout';
    return result.value === true ? 'installed' : 'not_installed';
  } catch {
    return 'unavailable';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function preflightWechat(guard: LoginGuard) {
  const status = await probe();
  if (status === 'installed' && guard.isCurrent()) ready.add(guard);
  return status;
}

export function checkWechatInstallation(guard?: LoginGuard) {
  return guard && ready.delete(guard) ? Promise.resolve('installed' as const) : probe();
}
