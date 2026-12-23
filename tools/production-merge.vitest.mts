import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import base from '../vitest.config';

export default defineConfig({
  ...base,
  resolve: {
    ...base.resolve,
    dedupe: ['@capacitor/core'],
    alias: [
      { find: /^capacitor-wifiprov$/, replacement: fileURLToPath(
        new URL('../../capacitor-wifiprov/dist/esm/index.js', import.meta.url)) },
      ...base.resolve.alias,
    ],
  },
  test: {
    ...base.test,
    globals: true,
    maxWorkers: 1,
    environment: 'jsdom',
    setupFiles: ['tools/production-merge.setup.ts'],
    include: [
      'src/app/core/device-v2/tasks/client.spec.ts',
      'src/app/sections/device/device-timer/timer.service.spec.ts',
      'src/app/tools/esp32-provision/esp32-provision.scan-terminal.spec.ts',
      'src/app/core/device-v2/provisioning/wifiprov-web-network.spec.ts',
      'src/app/core/protocol/device-v2/session.spec.ts',
      'src/app/core/device-v2/ble-direct/crypto-compat.spec.ts',
      'src/app/core/services/auth-session-scope.spec.ts',
    ],
  },
});
