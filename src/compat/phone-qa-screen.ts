import { environment } from '../environments/environment';

// Keep the guard outside Angular readiness, including a delayed or failed login.
if ('labScreenGuard' in environment && environment.labScreenGuard === true) {
  void import('./lab-screen-guard').then(({ installLabScreenGuard }) => {
    installLabScreenGuard(document, window, {
      showTestBadge: !('labScreenBadge' in environment) || environment.labScreenBadge !== false,
    });
  }).catch(err => console.warn('Lab screen protection unavailable', err));
}
