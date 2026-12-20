import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import base from '../vitest.config';
import { coreSuites } from './test-access-registration.suites.mjs';

// Core ports use the original relative vi.mock contract, which Angular's
// bundled unit-test runner intentionally does not support. Keep this list
// finite and leave real resource/template compilation to the Angular stage.
export default defineConfig({
  ...base,
  resolve: {
    ...base.resolve,
    dedupe: ['@capacitor/core'],
    alias: [
      ...(Array.isArray(base.resolve?.alias) ? base.resolve.alias : []),
      { find: /^capacitor-wifiprov$/, replacement: fileURLToPath(new URL('../../capacitor-wifiprov/src/index.ts', import.meta.url)) },
    ],
  },
  test: {
    ...base.test,
    globals: true,
    maxWorkers: 1,
    setupFiles: ['tools/test-access-registration.setup.ts'],
    include: coreSuites,
  },
});
