import { environment as cloudBeta } from './environment.cloud-beta';
import { readCloudSnapshotProfile } from '../app/core/device-v2/tasks/cloud-snapshot-profile';
import { cloudPhoneTimerProfile } from './cloud-phone-timer';

// Only this Angular file replacement consumes the optional company BLE selector.
declare const BLINKER_CLOUD_BLE_TIMER: string | undefined;
declare const BLINKER_CLOUD_TASK_SNAPSHOT: string | undefined;
const timer = typeof BLINKER_CLOUD_BLE_TIMER === 'undefined' ? undefined
  : cloudPhoneTimerProfile(BLINKER_CLOUD_BLE_TIMER, cloudBeta.gatewayBaseUrl,
    typeof BLINKER_CLOUD_TASK_SNAPSHOT === 'undefined' ? undefined
      : readCloudSnapshotProfile(BLINKER_CLOUD_TASK_SNAPSHOT));

// Shared lab phones use the company gateway. Keep manual testing free of the
// moving automation badge, while protecting the panel between interactions.
export const environment = {
  ...cloudBeta,
  ...(timer ? { cloudPhoneBleTaskCarrier: timer } : {}),
  // Only company test phones enroll with the private notification provider.
  deployment: { ...cloudBeta.deployment, messages: true, notifications: true },
  labScreenGuard: true,
  labScreenBadge: false,
};
if (timer && (environment.deployment.tasks !== true || environment.deployment.directAccess !== true)) {
  throw Error('CLOUD_PHONE_TIMER_DEPLOYMENT_INVALID');
}
