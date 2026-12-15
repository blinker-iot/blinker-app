import type { DataService } from '../../../core/services/data.service';
import { waitForDevicePageBootstrap } from '../../../core/device-v2/device-page-bootstrap';

export function waitForTaskPageBootstrap(data: DataService, signal: AbortSignal,
  authority: () => string): Promise<void> {
  return waitForDevicePageBootstrap(data, signal, authority,
    { changed: 'TASK_ACCOUNT_CHANGED', unavailable: 'TASK_CONTEXT_UNAVAILABLE' });
}
