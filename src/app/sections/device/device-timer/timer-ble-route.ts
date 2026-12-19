import { inject, InjectionToken, Injector } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { merge, type Observable } from 'rxjs';
import { Capacitor } from '@capacitor/core';
import { environment } from '../../../../environments/environment';
import type { DeviceV2AccountContext } from '../../../core/device-v2/account-scope';
import { DeviceUiPort, type DeviceUiConnection } from '../../../core/device-v2/device-ui.port';
import { TASK_BLE_CARRIER_PROFILE, taskCarrierBinding } from '../../../core/device-v2/tasks/task-carrier-context';
import { ADMITTED_ADMIN_BLE_TYPED_TASKS, DeviceV2BleService } from '../../../core/services/device-v2-ble.service';

export interface TimerBleRoute {
  allowed(id: string, account: DeviceV2AccountContext): boolean;
  hasCredential(id: string): Promise<boolean>;
  // Timing hint only. Never substitutes for the owner or private Admin checks.
  connected(id: string): boolean;
  open(id: string, signal: AbortSignal): DeviceUiConnection;
  ready(id: string): boolean;
  changes(id: string): Observable<unknown>;
}

// Only the two routed Timer views may acquire an ordinary Direct owner.
// A selected carrier alone does not prove native access or an Admin session.
export const TIMER_BLE_ROUTE = new InjectionToken<TimerBleRoute>('Timer BLE route');
export const timerBleRouteProvider = {
  provide: TIMER_BLE_ROUTE,
  useFactory: (): TimerBleRoute => {
    const route = inject(ActivatedRoute);
    const injector = inject(Injector);
    const profile = inject(TASK_BLE_CARRIER_PROFILE);
    const admitted = inject(ADMITTED_ADMIN_BLE_TYPED_TASKS);
    return {
      allowed: (id, account) => admitted && profile.sealed && environment.deployment.tasks
        && environment.deployment.directAccess && Capacitor.isNativePlatform()
        && route.snapshot.paramMap.get('id') === id && !!taskCarrierBinding(profile, account, id),
      hasCredential: id => injector.get(DeviceV2BleService).hasActiveCredential(id),
      connected: id => injector.get(DeviceV2BleService).connectionSnapshot(id) === 'ready',
      open: (id, signal) => injector.get(DeviceUiPort).openTaskDirectConnection(id, signal),
      ready: id => !!injector.get(DeviceV2BleService).captureAdminTaskPrivateContext(id),
      changes: id => {
        const ble = injector.get(DeviceV2BleService);
        return merge(ble.watchConnection(id), ble.watchCredentialChanges(id));
      },
    };
  },
};
