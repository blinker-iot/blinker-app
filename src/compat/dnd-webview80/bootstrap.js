// First dependency of the explicit legacy polyfill, before other libraries can
// cache animation constructors or bootstrap UI. Other realms are not enrolled.
import { installLegacyMotionTracking } from './legacy-motion.js';
try { installLegacyMotionTracking(); }
catch (error) {
  // Property editing must remain usable if instrumentation cannot be installed.
  // The geometry guard requires a valid observer and will refuse any drag.
  console.warn('Legacy drag motion observer unavailable', error);
}
