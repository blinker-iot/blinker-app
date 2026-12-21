import { environment as cloudBeta } from './environment.cloud-beta';

// Separate iOS-only build. No lab screen overlay. Request notification permission after login.
export const environment = {
  ...cloudBeta,
  iosPushQA: true,
};
