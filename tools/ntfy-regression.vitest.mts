import { defineConfig } from 'vitest/config';
import base from '../vitest.config';
export default defineConfig({ ...base, test: { ...base.test, globals: true,
  maxWorkers: 1, environment: 'jsdom', setupFiles: ['tools/production-merge.setup.ts'],
  include: ['src/app/core/services/ntfy.service.spec.ts'] } });
