import { assertTaskOperation, type TaskOperationDeadline } from '../tasks/task-carrier-context';

// WebCrypto cannot be aborted. Bound only local verification with no device,
// storage or HTTP side effects. A late digest must never resume the caller.
export async function verifyBleTaskWithin<T>(
  deadline: TaskOperationDeadline, signal: AbortSignal, verify: () => Promise<T>,
): Promise<T> {
  assertTaskOperation(deadline, signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let check!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    check = () => {
      try { assertTaskOperation(deadline, signal); }
      catch (error) { reject(error); return; }
      const remaining = Math.min(deadline.wall - Date.now(), deadline.monotonic - performance.now());
      timer = setTimeout(check, Math.max(1, Math.ceil(remaining)));
    };
    signal.addEventListener('abort', check, { once: true });
    check();
  });
  try {
    const pending = Promise.resolve().then(() => {
      assertTaskOperation(deadline, signal);
      return verify();
    });
    const result = await Promise.race([pending, interrupted]);
    assertTaskOperation(deadline, signal);
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', check);
  }
}
