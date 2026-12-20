import { environment as cloudBeta } from './environment.cloud-beta';

// Separate iOS-only build. No lab screen overlay, no automatic permission request.
export const environment = {
  ...cloudBeta,
  iosPushQA: true,
  deployment: { ...cloudBeta.deployment, messages: true, notifications: true },
};
