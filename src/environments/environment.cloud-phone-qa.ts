import { environment as cloudBeta } from './environment.cloud-beta';

// Shared lab phones use the company gateway. Keep manual testing free of the
// moving automation badge, while protecting the panel between interactions.
export const environment = {
  ...cloudBeta,
  labScreenGuard: true,
  labScreenBadge: false,
};
