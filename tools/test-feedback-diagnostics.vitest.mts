import { defineConfig } from 'vitest/config';
import base from '../vitest.config';
export default defineConfig({
  ...base,
  cacheDir: process.env['FEEDBACK_VITE_CACHE'] || 'build/feedback-diagnostics/vite',
  test: {
    ...base.test, globals: true, environment: 'jsdom', maxWorkers: 1,
    setupFiles: ['tools/test-feedback-diagnostics.setup.ts', 'src/test-setup.ts'],
    include: ['src/app/sections/feedback/*.spec.ts', 'src/app/core/injectable/server.interceptor.spec.ts'],
  },
});
